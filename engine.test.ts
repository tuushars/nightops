import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operate,type Ports } from './engine.ts';
import { pinnedScan } from './baseline.ts';
import type { Decision } from './sonar.ts';
const target={repository:'demo/demo',project:'demo',base:'main',sha:'a'.repeat(40)};
const candidate:Decision={issueId:'ABC',decision:'candidate',path:'src/list.ts',rule:'typescript:S1116',line:4,reason:'redundant-semicolon'};
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp(join(tmpdir(),'nightops-mock-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const calls:string[]=[];
  const ports:Ports={preflight:async()=>{},scan:async()=>[candidate],repair:async()=>{calls.push('repair');return {sha:'b'.repeat(40),worktree:dir};},seed:async()=>{calls.push('seed');return {analysisId:'open'};},stage:async()=>{calls.push('stage');},verify:async()=>{calls.push('verify');return {analysisId:'fixture'};},draft:async()=>{calls.push('draft');return {url:'fixture'};}};
  return {dir,ports,calls};
}
test('mock: verified handoffs happen once across restart and a second label',async t=>{
  const {dir,ports,calls}=await setup(t);
  for(const label of ['one','one','two'])assert.equal((await operate(dir,label,target,ports)).decisions[0].status,'pending-review');
  assert.deepEqual(calls,['repair','seed','stage','verify','draft']);
});
test('mock: verifier rejection never invokes publisher and cannot be retried by relabeling',async t=>{
  const {dir,ports,calls}=await setup(t);ports.verify=async()=>{calls.push('verify');throw Error('secret');};
  for(const label of ['one','two'])assert.equal((await operate(dir,label,target,ports)).decisions[0].reason,'verifier refused or failed');
  assert.deepEqual(calls,['repair','seed','stage','verify']);
});
test('mock: missing branch baseline blocks repair push and publication',async t=>{
  const {dir,ports,calls}=await setup(t);ports.seed=async()=>{calls.push('seed');throw Error();};
  assert.equal((await operate(dir,'one',target,ports)).decisions[0].reason,'seed refused or failed');
  assert.deepEqual(calls,['repair','seed']);
});
test('mock: planner limits candidates; skipped issues never enter repair',async t=>{
  const {dir,ports}=await setup(t);ports.scan=async()=>[...['4','3','2','1'].map(issueId=>({...candidate,issueId})),{...candidate,issueId:'5',decision:'defer',reason:'outside-safe-source'}];
  const r=await operate(dir,'one',target,ports);assert.deepEqual(r.decisions.filter(d=>d.status==='deferred').map(d=>d.reason),['run candidate limit','outside-safe-source']);
});
test('mock ports, real SIGKILL: restart after stage does not repeat scan, repair or staging',async t=>{
  const {dir,ports,calls}=await setup(t);
  const script=`import {FileOmegaDurableTaskJournalStore as Store} from '@future-agi/omega-core';
    import {operate} from './engine.ts';
    const save=Store.prototype.save;
    Store.prototype.save=async function(record){const saved=await save.call(this,record);if(saved.stepId==='stage' && saved.status==='succeeded')process.kill(process.pid,'SIGKILL');return saved;};
    await operate(process.argv[1],'crash',${JSON.stringify(target)}, {preflight:async()=>{},scan:async()=>[${JSON.stringify(candidate)}],repair:async()=>({sha:'b'.repeat(40),worktree:'mock'}),seed:async()=>({analysisId:'open'}),stage:async()=>{}});`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,dir],{encoding:'utf8',timeout:15000,cwd:new URL('.',import.meta.url)});
  assert.equal(child.signal,'SIGKILL',child.stderr);
  ports.scan=async()=>{throw Error('unexpected rescan');};
  assert.equal((await operate(dir,'crash',target,ports)).decisions[0].status,'pending-review');
  assert.deepEqual(calls,['verify','draft']);
});
test('mock: reject changed Sonar baseline during scan',async t=>{
  let n=0;t.mock.method(globalThis,'fetch',(u:URL)=>Response.json(u.pathname.endsWith('/list')?{branches:[{isMain:true,name:'main'}]}:{analyses:[{revision:target.sha,key:String(++n)}]}));
  await assert.rejects(pinnedScan({SONAR_PROJECT_KEY:'demo'},'main',target.sha,async()=>[]),/changed/);
});
