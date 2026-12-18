import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {repairBytes,runLocal} from './repair-local.ts';
import type {Decision} from './sonar.ts';

test('only the designated redundant semicolon may be deleted; mixed endings survive',()=>{
  const src=Buffer.from('x();;\r\n  ;  \ny();;');
  assert.equal(repairBytes(src,2,'    ').toString(),'x();;\r\n    \ny();;');
  for(const [l,a] of [[1,'x()'],[2,''],[3,'y();\n'],[0,''],[4,'']] as const) assert.throws(()=>repairBytes(src,l,a));
  assert.throws(()=>repairBytes(Buffer.from('break;'),1,'break'));
});

for(const scenario of ['pass','lint-failure','extra-output','unisolated']) test(`real local git, simulated container: ${scenario}`,async t=>{
  const root=await mkdtemp(join(tmpdir(),'nightops-local-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const repo=join(root,'repo'),state=join(root,'state'); await mkdir(join(repo,'src'),{recursive:true});
  const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8'}).trim();
  git('init','-q','--template='); await writeFile(join(repo,'src/foo.js'),'foo();;\n'); await writeFile(join(repo,'package.json'),'{}\n'); git('add','.');git('-c','user.name=Demo','-c','user.email=x@example.org','commit','-qm','base');
  const sha=git('rev-parse','HEAD'), branch='nightops/'+'b'.repeat(32), config=await readFile(join(repo,'.git/config'));
  await writeFile(join(repo,'src/foo.js'),'private edit'); await writeFile(join(repo,'secret'),'untracked');
  const env={NIGHTOPS_TIRION_IMAGE:'tirion@sha256:'+'a'.repeat(64),NIGHTOPS_CHECK_IMAGE:'checks@sha256:'+'b'.repeat(64),NIGHTOPS_MODEL_NETWORK:'nightops-model-only',GH_TOKEN:'do-not-pass'};
  const issue:Decision={decision:'candidate',rule:'javascript:S1116',path:'src/foo.js',line:1,issueId:'a',reason:'redundant-semicolon'};
  const scripts:string[]=[];
  const run=()=>runLocal(repo,sha,branch,issue,state,env,async (_bin,args)=>{
    assert.ok(!args.join(' ').includes('do-not-pass'));
    if(args[0]==='network') return scenario==='unisolated'?'false':'true';
    if(args[0]==='rm')return '';
    assert.ok(args.includes('--read-only'));
    if(args.includes('tirion')) {assert.ok(!args.includes('--mount')); assert.ok(args.includes('--max-model-requests')); assert.ok(!args.join(' ').includes('foo'));return scenario==='extra-output'?'"malicious()"':'"statement();"';}
    assert.ok(args.includes('none'));const snapshot=args[args.indexOf('--mount')+1].split('src=')[1].split(',')[0];
    assert.equal(await readFile(join(snapshot,'src/foo.js'),'utf8'),'foo();\n');await assert.rejects(readFile(join(snapshot,'secret'))); await assert.rejects(readFile(join(snapshot,'.git/config')));
    scripts.push(args.at(-1)!); if(scenario==='lint-failure'&&scripts.includes('lint'))throw Error('lint failed');return '';
  });
  if(scenario==='pass'){const result=await run();assert.equal(git('-C',result.worktree,'rev-parse',result.sha+'^'),sha);assert.equal(git('-C',result.worktree,'show',result.sha+':src/foo.js'),'foo();');assert.deepEqual(scripts,['test','lint']);}else await assert.rejects(run());
  await assert.rejects(run(),/EEXIST/); assert.equal(git('rev-parse','HEAD'),sha); assert.deepEqual(await readFile(join(repo,'.git/config')),config);assert.equal(await readFile(join(repo,'src/foo.js'),'utf8'),'private edit'); assert.equal(await readFile(join(repo,'secret'),'utf8'),'untracked');
});
