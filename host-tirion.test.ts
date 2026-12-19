import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runHostTirion,selectHostTirion} from './host-tirion.ts';
import {runLocal} from './repair-local.ts';
import type {Decision} from './sonar.ts';

const target={repository:'fixture/demo',project:'fixture',sha:'a'.repeat(40)};
const approval=(sha:string)=>`${target.repository} ${target.project} ${sha}`;
const config={NIGHTOPS_MODEL_WORKER:'macos-chatgpt',NIGHTOPS_GITHUB_REPO:target.repository,SONAR_PROJECT_KEY:target.project,
  NIGHTOPS_HOST_APPROVED_TARGET:approval(target.sha),NIGHTOPS_HOST_TIRION_BIN:'/bin/echo',NIGHTOPS_CHATGPT_MODEL:'gpt-test',NIGHTOPS_CHATGPT_ACCOUNT_ID:'test-account'};

async function temp(t:TestContext) {
  const root=await mkdtemp(join(await realpath(tmpdir()),'nightops-host-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}

test('host opt-in is macOS-only and pins all three approved coordinates',()=>{
  assert.equal(selectHostTirion({},target,'darwin'),undefined);
  assert.equal(selectHostTirion({...config,NIGHTOPS_MODEL_WORKER:'docker'},target,'darwin'),undefined);
  for(const [env,approved,platform] of [
    [config,undefined,'darwin'],[config,target,'linux'],[config,{...target,sha:'b'.repeat(40)},'darwin'],
    [config,{...target,project:'another'},'darwin'],[config,{...target,repository:'another/demo'},'darwin'],
    [{...config,NIGHTOPS_HOST_APPROVED_TARGET:undefined},target,'darwin'],
    [{...config,NIGHTOPS_MODEL_WORKER:'typo'},target,'darwin'],
  ] as const) assert.throws(()=>selectHostTirion(env,approved,platform),/exact approved demo/);
  for(const change of [{NIGHTOPS_HOST_TIRION_BIN:'tirion'},{NIGHTOPS_CHATGPT_MODEL:'model\nother'},
    {NIGHTOPS_CHATGPT_ACCOUNT_ID:'../other'},{NIGHTOPS_CHATGPT_ACCOUNT_ID:undefined},{NIGHTOPS_CHATGPT_AUTH_FILE:'/signed-in.json'}]) {
    assert.throws(()=>selectHostTirion({...config,...change},target,'darwin'),/Invalid host Tirion/);
  }
  assert.deepEqual(selectHostTirion({...config,NIGHTOPS_CHATGPT_ACCOUNT_ID:undefined,NIGHTOPS_CHATGPT_AUTH_FILE:'/signed-in.json'},target,'darwin')?.auth,{file:'/signed-in.json'});
});

test('host launch isolates settings, links only the saved account store and cleans up on failure',async t=>{
  const root=await temp(t), accounts=join(root,'auth/accounts');
  await mkdir(accounts,{recursive:true,mode:0o700});
  await writeFile(join(root,'user-settings.toml'),'ambient settings must not be read');
  const settings=selectHostTirion({...config,NIGHTOPS_CHATGPT_TIRION_HOME:root},target,'darwin')!;
  let created:string|undefined;
  await assert.rejects(runHostTirion(settings,[],[],async (_binary,_args,cwd,env)=>{
    created=env.TIRION_HOME!;
    assert.deepEqual(await readdir(cwd),[]);
    assert.deepEqual(await readdir(env.HOME!),[]);
    assert.deepEqual(Object.keys(env).sort(),['HOME','LANG','PATH','TIRION_HOME','TMPDIR']);
    assert.equal(await realpath(join(created,'auth/accounts')),accounts);
    assert.deepEqual(await readdir(created),['auth','config']);
    const settings=await readFile(join(created,'config/user-settings.toml'),'utf8');
    assert.match(settings,/\[hooks\]\nenabled = false/);
    assert.match(settings,/service = "openai_codex"/);
    assert.match(settings,/source = "oauth", scope = "user", id = "test-account"/);
    assert.doesNotMatch(settings,/ambient settings|mcp|ollama|base_url/);
    throw Error('private provider diagnostic');
  }),/^Error: Host Tirion ChatGPT invocation failed$/);
  assert.ok(created);
  await assert.rejects(lstat(created),{code:'ENOENT'});
});

test('host can reference a private Codex login file without copying it',async t=>{
  const root=await temp(t), file=join(root,'fixture.json');
  await writeFile(file,'fixture contents',{mode:0o600});
  const settings=selectHostTirion({...config,NIGHTOPS_CHATGPT_ACCOUNT_ID:undefined,NIGHTOPS_CHATGPT_AUTH_FILE:file},target,'darwin')!;
  await assert.rejects(runHostTirion(settings,[],[root],async()=>assert.fail('must not use credentials from repair data')),/Host Tirion/);
  const reply=await runHostTirion(settings,[],[],async (_binary,_args,_cwd,env)=>{
    const settings=await readFile(join(env.TIRION_HOME!,'config/user-settings.toml'),'utf8');
    assert.ok(settings.includes(`source = "oauth_file", path = ${JSON.stringify(file)}`));
    assert.doesNotMatch(settings,/fixture contents/);
    assert.deepEqual(await readdir(env.TIRION_HOME!),['config']);
    return 'reply';
  });
  assert.equal(reply,'reply');
});

for(const scenario of ['pass','bad-reply','lint-failure','missing-image','wrong-issue'] as const) test(`macOS host with real Git and simulated processes: ${scenario}`,async t=>{
  const root=await temp(t), repo=join(root,'repo'), state=join(root,'state'), auth=join(root,'auth');
  await mkdir(join(repo,'src'),{recursive:true});
  await writeFile(auth,'not a real credential',{mode:0o600});
  const path='src/measurement.js', original='export function measurement() {\n  return NaN;\n}\n';
  await writeFile(join(repo,path),original);
  const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8'}).trim();
  git('init','--quiet','--template=','--object-format=sha1');git('add','.');
  git('-c','user.name=Fixture','-c','user.email=demo@localhost','commit','--quiet','--no-gpg-sign','-m','base');
  const sha=git('rev-parse','HEAD'), branch='nightops/'+'b'.repeat(32);
  const issue:Decision={issueId:'fixture',path,line:2,rule:`javascript:${scenario==='wrong-issue'?'S1116':'S7773'}`,decision:'candidate',reason:'fixture'};
  const env={...config,NIGHTOPS_HOST_APPROVED_TARGET:approval(sha),NIGHTOPS_CHATGPT_ACCOUNT_ID:undefined,NIGHTOPS_CHATGPT_AUTH_FILE:auth,
    NIGHTOPS_CHECK_IMAGE:'check@sha256:'+'a'.repeat(64),SONAR_TOKEN:'fixture-secret',GH_TOKEN:'fixture-secret'};
  const events:string[]=[];
  const invoke=()=>runLocal(repo,sha,branch,issue,state,env,async(_bin,args)=>{
    if(args[0]==='image') {
      assert.deepEqual(args,['image','inspect',env.NIGHTOPS_CHECK_IMAGE]);events.push('image');
      if(scenario==='missing-image') throw Error('Missing validation image');
    } else if(args[0]!=='rm') {
      assert.equal(args[0],'run');assert.equal(args[args.indexOf('--network')+1],'none');
      assert.ok(args.includes('--read-only') && args.includes('--pull=never') && args.includes('--cap-drop=ALL'));
      const mount=args[args.indexOf('--mount')+1];
      const snapshot=/^type=bind,src=(.+),dst=\/project,readonly$/.exec(mount)?.[1];
      assert.ok(snapshot);
      assert.equal(await readFile(join(snapshot,path),'utf8'),original.replace('return NaN','return Number.NaN'));
      await assert.rejects(lstat(join(snapshot,'.git')),{code:'ENOENT'});
      events.push(args.at(-1)!);
      if(scenario==='lint-failure' && args.at(-1)==='lint') throw Error('Validation lint failed');
    }
    return '';
  },{target:{...target,sha},platform:'darwin',hostProcess:async(_binary,args,_cwd,childEnv)=>{
    events.push('infer');
    assert.equal(args[args.indexOf('--shell-sandbox')+1],'required');
    assert.equal(args[args.indexOf('--deny-tool')+1],'*');
    assert.ok(args.includes('--no-subagents') && args.includes('--in-process') && args.includes('--ephemeral'));
    assert.equal(args[args.indexOf('--max-model-requests')+1],'1');
    assert.match(args.at(-1)!,/Statement: "return NaN;"/);
    assert.doesNotMatch(args.join(' '),/measurement|fixture-secret|demo\/|github/);
    assert.equal(childEnv.GH_TOKEN,undefined);assert.equal(childEnv.SONAR_TOKEN,undefined);
    return scenario==='bad-reply'?'"return Number.NaN; // extra"':'"return Number.NaN;"';
  }});
  if(scenario==='pass') {
    const {sha:commit,worktree}=await invoke();
    assert.equal(git('-C',worktree,'rev-parse',`${commit}^`),sha);
    assert.equal(git('-C',worktree,'show',`${commit}:${path}`),original.replace('return NaN','return Number.NaN').trimEnd());
  } else {
    const reason={ 'bad-reply':/Invalid worker response/,'lint-failure':/Validation lint failed/,'missing-image':/Missing validation image/,'wrong-issue':/approved S7773 measurement fixture/ }[scenario];
    await assert.rejects(invoke(),reason);
  }
  assert.deepEqual(events,scenario==='pass'||scenario==='lint-failure'?['image','infer','test','lint']:scenario==='bad-reply'?['image','infer']:scenario==='missing-image'?['image']:[]);
  assert.equal(git('rev-parse','HEAD'),sha);
  assert.equal(await readFile(join(repo,path),'utf8'),original);
});
