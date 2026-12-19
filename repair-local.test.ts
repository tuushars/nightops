import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath,symlink,link,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {checkFixedReply,planNaNRepair,prepareRepairState,repairBytes,runLocal} from './repair-local.ts';
import type {Decision} from './sonar.ts';

test('only the designated redundant semicolon may be deleted; mixed endings survive',()=>{
  const src=Buffer.from('x();;\r\n  ;  \ny();;');
  assert.equal(repairBytes(src,2,'    ').toString(),'x();;\r\n    \ny();;');
  for(const [l,a] of [[1,'x()'],[2,''],[3,'y();\n'],[0,''],[4,'']] as const) assert.throws(()=>repairBytes(src,l,a));
  assert.throws(()=>repairBytes(Buffer.from('break;'),1,'break'));
});

test('S7773 qualifies only the exact return expression and preserves all other bytes',()=>{
  const source=Buffer.from('\uFEFFexport function reading(): number {\r\n\treturn NaN;  \n}\r\n');
  const plan=planNaNRepair(source,2,'src/read.ts');
  assert.deepEqual(plan.fixed,Buffer.from('\uFEFFexport function reading(): number {\r\n\treturn Number.NaN;  \n}\r\n'));
  assert.equal(plan.expected,'return Number.NaN;');
  assert.ok(!plan.prompt.includes('reading'));
  checkFixedReply(JSON.stringify(plan.expected),plan.expected);
  for(const output of ['{"answer":"return Number.NaN;"}','"return Number.NaN; /* extra */"','"NaN"','```json\n"return Number.NaN;"\n```']) {
    assert.throws(()=>checkFixedReply(output,plan.expected),/Invalid worker response/);
  }
});

test('S7773 refuses ambiguous syntax, scope, or issue line',()=>{
  const fn='export function reading() {\n  return NaN;\n}';
  const cases:[string,number][]=[
    [fn,1], [fn.replace('export ',''),2], [fn.replace('reading()','reading(NaN)'),2],
    [fn.replace('reading()','reading(Number)'),2], [fn+'\nconst Numb\\u0065r = {};',2],
    [fn+'\nconst other = NaN;',2], [fn+'\neval("0");',2], [fn.replace('NaN','Number.NaN'),2],
    [fn.replace('NaN','parseInt("x")'),2], [fn.replace('NaN','value.NaN'),2],
    [fn.replace('NaN','N\\u0061N'),2], [fn.replace(';','; return NaN;'),2],
    ['export {}; /*\n  return NaN;\n*/',2], ['export const x=`\n  return NaN;\n`;',2],
    [fn+'\nfunction (',2], [fn.replace('\n','\u2028'),2],
  ];
  for (const [source,line] of cases) assert.throws(()=>planNaNRepair(Buffer.from(source),line,'src/read.js'),/NaN/);
});

test('state validation rejects overlap, traversal and symlink aliases before writing',async t=>{
  const root=await mkdtemp(join(await realpath(tmpdir()),'nightops-state-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo=join(root,'repo'), outside=join(root,'outside');
  await mkdir(repo);await mkdir(outside);
  const repoAlias=join(root,'repo-alias'), outsideAlias=join(root,'outside-alias');
  await symlink(repo,repoAlias);await symlink(outside,outsideAlias);
  for(const state of [root,join(repo,'new','state'),join(repoAlias,'new','state'),
    join(outsideAlias,'new','state'),outsideAlias,`${outside}/../escape`,join(outside,'bad,name','state')]) {
    await assert.rejects(prepareRepairState(repoAlias,state),/separate private|canonical repair|Invalid repair state/);
  }
  assert.deepEqual(await readdir(repo),[]);assert.deepEqual(await readdir(outside),[]);
  assert.deepEqual((await readdir(root)).sort(),['outside','outside-alias','repo','repo-alias']);
  const state=join(root,'repo-sibling','runs','repair');
  assert.deepEqual(await prepareRepairState(repoAlias,state),{source:repo,state});
});

for(const scenario of ['pass','nan-pass','nan-extra-output','nan-shadowed','lint-failure','extra-output','unisolated','tracked-symlink','linked-checkout','linked-source','linked-parent','hard-linked-source','linked-snapshot','changed-source']) test(`real local git, simulated container: ${scenario}`,async t=>{
  const root=await mkdtemp(join(await realpath(tmpdir()),'nightops-local-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const repo=join(root,'repo'),state=join(root,'state'); await mkdir(join(repo,'src'),{recursive:true});
  const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8'}).trim();
  const nan=scenario.startsWith('nan-');
  const original=nan?`export function foo(${scenario==='nan-shadowed'?'Number':''}) {\n  return NaN;\n}\n`:'foo();;\n';
  const wanted=nan?original.replace('return NaN;','return Number.NaN;'):'foo();\n';
  git('init','-q','--template='); await writeFile(join(repo,'src/foo.js'),original); await writeFile(join(repo,'package.json'),'{}\n');
  if(scenario==='tracked-symlink') await symlink('foo.js',join(repo,'src/alias.js'));
  git('add','.');git('-c','user.name=Demo','-c','user.email=x@example.org','commit','-qm','base');
  const sha=git('rev-parse','HEAD'), branch='nightops/'+'b'.repeat(32), config=await readFile(join(repo,'.git/config'));
  await writeFile(join(repo,'src/foo.js'),'private edit'); await writeFile(join(repo,'secret'),'untracked');
  const env={NIGHTOPS_TIRION_IMAGE:'tirion@sha256:'+'a'.repeat(64),NIGHTOPS_CHECK_IMAGE:'checks@sha256:'+'b'.repeat(64),NIGHTOPS_MODEL_NETWORK:'nightops-model-only',GH_TOKEN:'do-not-pass'};
  const issue:Decision={decision:'candidate',rule:nan?'javascript:S7773':'javascript:S1116',path:'src/foo.js',line:nan?2:1,issueId:'a',reason:'redundant-semicolon'};
  const scripts:string[]=[];
  const outside=join(root,'outside');await mkdir(outside);await writeFile(join(outside,'foo.js'),'foo();;\n');
  const run=()=>runLocal(repo,sha,branch,issue,state,env,async (_bin,args,cwd)=>{
    assert.ok(!args.join(' ').includes('do-not-pass'));
    if(args[0]==='network') {
      if(scenario==='linked-checkout') await symlink(outside,join(cwd,'checkout'));
      return scenario==='unisolated'?'false':'true';
    }
    if(args[0]==='rm')return '';
    assert.ok(args.includes('--read-only'));
    if(args.includes('tirion')) {
      assert.ok(!args.includes('--mount'));assert.ok(args.includes('--max-model-requests'));assert.ok(!args.join(' ').includes('foo'));
      assert.notEqual(scenario,'tracked-symlink','must not run the model for a tree with a symlink');
      assert.notEqual(scenario,'nan-shadowed','ambiguous bindings must be rejected before inference');
      assert.deepEqual(args.slice(args.indexOf('--deny-tool'),args.indexOf('--deny-tool')+2),['--deny-tool','*']);
      assert.ok(args.includes('--no-subagents'));
      if(nan) return scenario==='nan-pass'?'"return Number.NaN;"':'"return Number.NaN; /* extra */"';
      const src=join(cwd,'checkout','src'), file=join(src,'foo.js');
      if(scenario==='changed-source') await writeFile(file,'different();;\n');
      if(scenario==='linked-source' || scenario==='hard-linked-source') {
        await rm(file);
        await (scenario==='linked-source'?symlink:link)(join(outside,'foo.js'),file);
      }
      if(scenario==='linked-parent') {await rm(src,{recursive:true});await symlink(outside,src);}
      if(scenario==='linked-snapshot') await symlink(outside,join(cwd,'snapshot'));
      return scenario==='extra-output'?'"malicious()"':'"statement();"';
    }
    assert.ok(args.includes('none'));const snapshot=args[args.indexOf('--mount')+1].split('src=')[1].split(',')[0];
    assert.equal(await readFile(join(snapshot,'src/foo.js'),'utf8'),wanted);await assert.rejects(readFile(join(snapshot,'secret'))); await assert.rejects(readFile(join(snapshot,'.git/config')));
    scripts.push(args.at(-1)!); if(scenario==='lint-failure'&&scripts.includes('lint'))throw Error('lint failed');return '';
  });
  if(scenario==='pass'||scenario==='nan-pass'){const result=await run();assert.equal(git('-C',result.worktree,'rev-parse',result.sha+'^'),sha);assert.equal(git('-C',result.worktree,'show',result.sha+':src/foo.js'),wanted.trimEnd());assert.deepEqual(scripts,['test','lint']);}else {
    const expected=scenario==='linked-checkout'||scenario==='linked-snapshot'?/EEXIST/
      :scenario==='tracked-symlink'?/Unsupported repository tree/
      :scenario==='changed-source'?/Repair source changed before write/
      :scenario==='nan-shadowed'?/Ambiguous NaN or Number binding/
      :scenario==='nan-extra-output'?/Invalid worker response/
      :scenario.includes('linked')?/canonical repair source|singly linked regular/:undefined;
    await assert.rejects(run(),error=>!expected || expected.test(String(error)));
    if(scenario.includes('linked')) assert.deepEqual(scripts,[]);
  }
  assert.deepEqual(await readdir(outside),['foo.js']);
  assert.equal(await readFile(join(outside,'foo.js'),'utf8'),'foo();;\n');
  await assert.rejects(run(),/EEXIST/); assert.equal(git('rev-parse','HEAD'),sha); assert.deepEqual(await readFile(join(repo,'.git/config')),config);assert.equal(await readFile(join(repo,'src/foo.js'),'utf8'),'private edit'); assert.equal(await readFile(join(repo,'secret'),'utf8'),'untracked');
});
