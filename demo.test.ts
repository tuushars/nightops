import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planNaNRepair, repairBytes } from './repair-local.ts';
const demo = fileURLToPath(new URL('./setup/disposable-demo.ts',import.meta.url));
const invokeDemo = (tmp:string,args:string[],env:NodeJS.ProcessEnv={}) => spawnSync(process.execPath,[demo,...args],{
  cwd:tmp,env:{...process.env,...env,TMPDIR:tmp,TMP:tmp,TEMP:tmp},encoding:'utf8'
});
const invoke = (tmp:string,...args:string[]) => invokeDemo(tmp,args);
test('demo rejects path arguments in every mode before creating any files',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'nightops-demo-test-'));t.after(()=>rm(tmp,{recursive:true,force:true}));
  for(const args of [['--prepare-only'],['--run'],['--prepare-only','--s7773'],['--run','--s7773'],['--run-host']]) {
    for(const path of ['local-name','../escape',join(tmp,'absolute')]) {
      const result=invoke(tmp,...args,path);
      assert.equal(result.status,1);
      assert.match(result.stderr,/custom paths are not accepted/);
      assert.deepEqual(await readdir(tmp),[]);
    }
  }
});
test('disposable target has no remote; behavior tests and lint distinguish the single permitted edit',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'nightops-demo-test-'));t.after(()=>rm(tmp,{recursive:true,force:true}));
  for(let i=0;i<2;i++) {
    const prepared=invoke(tmp,'--prepare-only');
    assert.equal(prepared.status,0,prepared.stderr);
  }
  const dirs=await readdir(tmp);
  assert.equal(dirs.length,2);
  for(const dir of dirs) assert.match(dir,/^nightops-demo-/);
  const cwd=join(tmp,dirs[0],'target');
  const remote=spawnSync('git',['remote'],{cwd,encoding:'utf8'});assert.equal(remote.status,0);assert.equal(remote.stdout,'');
  const check=(mode:string)=>spawnSync(process.execPath,['check.js',mode],{cwd});
  assert.equal(check('test').status,0);assert.equal(check('lint').status,1);
  const source=join(cwd,'src/value.js'),bytes=await readFile(source);
  await writeFile(source,repairBytes(bytes,3,bytes.toString().split('\n')[2].slice(0,-1)));
  assert.equal(check('test').status,0);assert.equal(check('lint').status,0);
  const ci=await readFile(join(cwd,'.github/workflows/check.yml'),'utf8');assert.match(ci,/nightops\/\*\*/);assert.match(ci,/sonar\.scm\.revision=/);
});

test('measurement fixture has one standalone global, with behavior preserved by the planned edit',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'nightops-measurement-test-'));t.after(()=>rm(tmp,{recursive:true,force:true}));
  const prepared=invoke(tmp,'--prepare-only','--s7773');
  assert.equal(prepared.status,0,prepared.stderr);
  const [dir]=await readdir(tmp), cwd=join(tmp,dir,'target');
  const path='src/measurement.js', source=join(cwd,path), bytes=await readFile(source);
  assert.equal(bytes.toString().split('\n')[4],'    return NaN;');
  assert.deepEqual(bytes.toString().match(/\b(?:NaN|Number)\b/g),['NaN']);
  const remote=spawnSync('git',['remote'],{cwd,encoding:'utf8'});assert.equal(remote.status,0);assert.equal(remote.stdout,'');
  const check=(mode:string)=>spawnSync(process.execPath,['check.js',mode],{cwd});
  assert.equal(check('test').status,0);assert.equal(check('lint').status,1);
  const {fixed,expected,prompt}=planNaNRepair(bytes,5,path);
  assert.equal(expected,'return Number.NaN;');
  assert.doesNotMatch(prompt,/measurement\.js|parseMeasurement/);
  assert.deepEqual(fixed,Buffer.from(bytes.toString().replace('return NaN;','return Number.NaN;')));
  await writeFile(source,fixed);
  assert.equal(check('test').status,0);assert.equal(check('lint').status,0);
});

test('host preview refuses inherited repository context and shared configuration',async t=>{
  const root=await mkdtemp(join(tmpdir(),'nightops-host-context-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const tmp=join(root,'nested');await mkdir(tmp);
  for(const entry of ['.git','tirion-settings.toml']) {
    const marker=join(root,entry);await writeFile(marker,'');
    const result=invokeDemo(tmp,['--run-host'],{NIGHTOPS_DEMO_MODEL:'test-model'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/outside repositories and shared Tirion settings/);
    assert.deepEqual(await readdir(tmp),[]);
    await rm(marker);
  }
});

test('fixture host uses a fresh config and the exact tool-free contract; bad answers produce no preview',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'nightops-host-test-'));t.after(()=>rm(tmp,{recursive:true,force:true}));
  const bin=join(tmp,'bin');await mkdir(bin);
  const shim=join(bin,'configured-tirion');
  await writeFile(shim,`#!/bin/sh
exec '${process.execPath.replaceAll("'","'\\''")}' --input-type=module -e '
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
assert.deepEqual(readdirSync("."), []);
assert.equal(process.env.TIRION_OFFLINE, "1");
assert.equal(process.env.PATH, "/usr/bin:/bin:/usr/sbin:/sbin");
assert.equal(process.env.SONAR_TOKEN, undefined);
assert.equal(process.env.GITHUB_TOKEN, undefined);
assert.equal(process.env.TIRION_HOME, join(process.env.HOME, ".tirion"));
const settings = readFileSync(join(process.env.TIRION_HOME,"config/user-settings.toml"),"utf8");
assert.match(settings, /enabled = false/);
assert.match(settings, /127\.0\.0\.1:11434/);
assert.match(settings, /test-model/);
assert.doesNotMatch(settings, /mcp|plugin|credential/);
const args = process.argv.slice(1);
const value = (flag) => args[args.indexOf(flag)+1];
assert.equal(value("--shell-sandbox"), "required");
assert.equal(value("--deny-tool"), "*");
assert.equal(value("--max-model-requests"), "1");
assert.equal(value("--prompt-permission-mode"), "fail-on-ask");
for (const flag of ["--no-subagents","--in-process","--ephemeral"]) assert.ok(args.includes(flag));
assert.match(value("--prompt"), /return NaN;/);
assert.doesNotMatch(value("--prompt"), /measurement|secret-placeholder|target/);
process.stdout.write(readFileSync(join(process.env.TMPDIR,"..","..","bin","reply"),"utf8"));
' -- "$@"
`,{mode:0o700});
  const env={NIGHTOPS_HOST_TIRION_BIN:shim,PATH:bin,NIGHTOPS_DEMO_MODEL:'test-model',SONAR_TOKEN:'secret-placeholder',GITHUB_TOKEN:'secret-placeholder'};
  for(const binary of ['', 'tirion', bin, join(bin,'absent')]) {
    const result=invokeDemo(tmp,['--run-host'],{...env,NIGHTOPS_HOST_TIRION_BIN:binary});
    assert.equal(result.status,1);
    assert.deepEqual(await readdir(tmp),['bin']);
  }
  for(const model of ['local model','local\n','local:CLOUD']) {
    const result=invokeDemo(tmp,['--run-host'],{...env,NIGHTOPS_DEMO_MODEL:model});
    assert.match(result.stderr,/installed local Ollama model/);
    assert.deepEqual(await readdir(tmp),['bin']);
  }
  for(const good of [true,false]) {
    await writeFile(join(bin,'reply'),JSON.stringify(good?'return Number.NaN;':'return undefined;'));
    const result=invokeDemo(tmp,['--run-host'],env);
    const root=result.stdout.match(/^Disposable demo directory: (.+)$/m)?.[1];
    assert.ok(root,result.stderr);
    const seed=await readFile(join(root,'target/src/measurement.js'),'utf8');
    assert.match(seed,/return NaN;/);
    if(good) {
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual((await readdir(root)).sort(),['host-preview','target']);
      assert.equal(await readFile(join(root,'host-preview/src/measurement.js'),'utf8'),seed.replace('return NaN;','return Number.NaN;'));
    } else {
      assert.equal(result.status,1);
      assert.match(result.stderr,/Invalid worker response/);
      assert.deepEqual(await readdir(root),['target']);
    }
  }
});
