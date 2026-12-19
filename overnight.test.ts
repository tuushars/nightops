import { test,type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { overnight,type Schedule } from './overnight.ts';
const fixture:Schedule={label:'fixture',mode:'dry-run',target:['fixture'],duration:21600,interval:900};
async function temp(t:TestContext){const root=await mkdtemp(join(tmpdir(),'fixture-night-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
function fake(){let time=1000;return {now:()=>time,wait:async(ms:number)=>{assert.ok(ms>0);time+=ms;}};}
test('simulated six-hour window, no boundary scan, stable replay and distinct cycle IDs',async t=>{
  const root=await temp(t), clock=fake(), labels=new Set<string>();
  const report=await overnight(root,fixture,async id=>{labels.add(id);return {issues:[{issueId:'one'}]};},clock);
  assert.equal(labels.size,24);assert.equal(report.uniqueIssues,1);assert.equal(report.verifiedFixes,0);assert.equal(report.elapsedMs,21600000);assert.equal(report.missedSlots,0);
  assert.deepEqual(await overnight(root,fixture,async()=>assert.fail(),clock),report);
  await assert.rejects(overnight(root,{...fixture,interval:60},async()=>[],clock),/changed/);
});
test('omitting the clock uses wall time for the schedule and report',async t=>{
  const root=await temp(t);
  let now=123000;
  t.mock.method(Date,'now',()=>now);
  const report=await overnight(root,{...fixture,duration:1,interval:1},async()=>{
    now+=1000;
    return {issues:[]};
  });
  assert.equal(report.startedAt,new Date(123000).toISOString());
  assert.equal(report.closedAt,new Date(124000).toISOString());
  assert.equal(report.elapsedMs,1000);
  assert.equal(report.cycles.length,1);
});
test('long failed scan records failure, skips stale ticks and never logs provider diagnostic',async t=>{
  const root=await temp(t), clock=fake();let n=0;
  const r=await overnight(root,{...fixture,duration:4,interval:1},async()=>{if(!n++){await clock.wait(2500);throw Error('private-diagnostic');}return {issues:[]};},clock);
  assert.deepEqual(r.cycles.map(c=>c.slot),[0,2,3]);assert.equal(r.failedCycles,1);assert.equal(r.missedSlots,1);assert.equal(r.cycles[0].result,null);
  const log=await readFile(join(root,r.id,'events.jsonl'),'utf8');assert.match(log,/cycle-failed/);assert.doesNotMatch(log,/private-diagnostic/);
});
test('OS lock prevents concurrent owner and is released on SIGKILL; restart uses same activity label',async t=>{
  const root=await temp(t), config={...fixture,duration:1,interval:1};
  const script=`import { overnight } from './overnight.ts';import {writeFileSync} from 'node:fs';
    await overnight(process.argv[1],JSON.parse(process.argv[2]),async label=>{writeFileSync(process.argv[1]+'/active',label);process.kill(process.pid,'SIGKILL');},{now:()=>1000});`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,root,JSON.stringify(config)],{cwd:new URL('.',import.meta.url),timeout:10000,encoding:'utf8'});
  assert.equal(child.signal,'SIGKILL',child.stderr);const active=await readFile(join(root,'active'),'utf8');
  const r=await overnight(root,config,async label=>{await assert.rejects(overnight(root,config,async()=>[],fake()),/locked/);return {label};},fake());
  assert.equal(r.cycles[0].result.label,active);assert.equal(r.recoveredCycles,1);assert.equal(r.schedulerStarts,2);
});
test('rejects invalid time windows and labels before scanning',async t=>{const root=await temp(t);for(const change of [{interval:0},{duration:Infinity},{interval:0.5},{duration:1},{label:'../bad'}]) await assert.rejects(overnight(root,{...fixture,...change},async()=>[],fake()),/Invalid schedule/);});
