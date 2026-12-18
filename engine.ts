import { createHash } from 'node:crypto';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from '@future-agi/omega-core';
import { defineHarness, type HarnessHandle } from '@future-agi/omega-sdk';
import type { Decision } from './sonar.ts';

export interface Target { repository:string; project:string; base:string; sha:string }
export interface Ports {
  preflight():Promise<void>; scan():Promise<Decision[]>;
  repair(branch:string, issue:Decision):Promise<{sha:string,worktree:string}>;
  seed(branch:string,issue:Decision):Promise<{analysisId:string}>;
  stage(branch:string,sha:string,worktree:string):Promise<void>;
  verify(branch:string,sha:string,issue:Decision):Promise<{analysisId:string}>;
  draft(branch:string,sha:string):Promise<{url:string}>;
}
const key = (...parts:string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// All persisted role outputs are selected fields. Never journal subprocess output or env.
export async function operate(dir:string,label:string,target:Target,ports:Ports) {
  const {repository,project,base,sha} = target;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[\w.:-]+$/.test(project) || !/^[\w./-]+$/.test(base) || !/^[0-9a-f]{40}$/.test(sha) || !/^[\w-]{1,64}$/.test(label)) throw Error('Invalid target or run label');
  const identity = key('v2-branch-baseline',repository.toLowerCase(),project,base,sha);
  const runId = key(identity,label);
  await mkdir(dir,{recursive:true,mode:0o700});
  // A local OS-backed writer lock expires when the process dies. One state root per deployment.
  const lock = new DatabaseSync(join(dir,'operator.sqlite'));
  const since = Date.now();
  let harness:HarnessHandle | undefined;
  try {
    lock.exec('BEGIN IMMEDIATE');
    await ports.preflight();
    harness=await defineHarness({name:'nightops-maintenance',sandbox:'local'}).start();
    async function role<T>(scope:string,name:string,fn:()=>Promise<T>):Promise<T> {
      const journal = new FileOmegaDurableTaskJournalStore(join(dir,`${scope}-${name}.jsonl`));
      const log = (event:string, detail?:string)=>appendFile(join(dir,`${runId}-events.jsonl`), JSON.stringify({at:new Date().toISOString(),runId,scope,role:name,event,detail})+'\n',{mode:0o600});
      let executed=false;
      const receipt = await runOmegaDurableTaskEpoch({taskId:name,epochId:scope,journal,steps:[{stepId:name,stepKind:'activity',handler:async()=>{
        executed=true; await log('started');
        try {
          const process=await harness!.defineAgentProcess<T>({name,main:fn}).start();
          if(process.error || process.record.status!=='stopped' || process.value===undefined)throw process.error??Error('Role stopped');
          await log('completed'); return {result:process.value};
        }
        catch (err) {
          const message=err instanceof Error ? err.message : '';
          // Only literal diagnostics we control are safe to persist.
          const safe=['Sonar gate not OK','No exact branch issue fix evidence','Branch analysis changed during verification','Exact branch analysis not available before timeout','Sonar verification read failed','GitHub publication checks failed','Invalid worker response','Rejected semicolon repair','Sonar baseline revision mismatch','Sonar baseline changed','Docker validation: test failed','Docker validation: lint failed'];
          await log('failed',safe.includes(message)?message:`${name} refused or failed`);
          throw Error(`${name} refused or failed`);
        }
      }}]}).catch(()=>{ throw Error(`${name} refused or failed`); });
      if (receipt.status !== 'succeeded') throw Error(`${name} refused or failed`);
      if(!executed)await log('checkpoint-reused');
      return receipt.steps[0].result as T;
    }
    const issues = await role(runId,'scanner',ports.scan);
    const plan = await role(runId,'planner',async()=>issues.filter(i=>i.decision==='candidate').sort((a,b)=>a.issueId.localeCompare(b.issueId)).map(i=>i.issueId).slice(0,3));
    const decisions = [];
    for (const issue of issues) {
      if (!plan.includes(issue.issueId)) { decisions.push({issueId:issue.issueId,status:'deferred',reason:issue.decision==='candidate'?'run candidate limit':issue.reason}); continue; }
      const scope = key(identity,issue.issueId);
      const branch = `nightops/${key(repository.toLowerCase(),project,issue.issueId).slice(0,32)}`;
      try {
        const {sha:commit,worktree} = await role(scope,'repair',async()=>{
          const r = await ports.repair(branch,issue);
          if (!/^[0-9a-f]{40}$/.test(r.sha) || r.sha===sha) throw Error();
          return {sha:r.sha,worktree:r.worktree};
        });
        const seed = await role(scope,'seed',async()=>{await ports.preflight(); return ports.seed(branch,issue);});
        await role(scope,'stage',async()=>{await ports.preflight(); await ports.stage(branch,commit,worktree); return true;});
        const analysis = await role(scope,'verifier',()=>ports.verify(branch,commit,issue));
        const pr = await role(scope,'publisher',async()=>{await ports.preflight();return ports.draft(branch,commit);});
        decisions.push({issueId:issue.issueId,status:'pending-review',branch,commit,baselineAnalysisId:seed.analysisId,analysisId:analysis.analysisId,url:pr.url});
      } catch (e) { decisions.push({issueId:issue.issueId,status:'deferred',reason:e instanceof Error && /^(repair|seed|stage|verifier|publisher) refused or failed$/.test(e.message)?e.message:'checkpoint failure'}); }
    }
    const report = {mode:'repair',runId,baseSha:sha,started:new Date(since).toISOString(),finished:new Date().toISOString(),durationMs:Date.now()-since,decisions};
    const file = join(dir,`${runId}-report.json`);
    await writeFile(file+'.tmp',JSON.stringify(report,null,2)+'\n',{mode:0o600}); await rename(file+'.tmp',file);
    return report;
  } finally { try { await harness?.stop(); } finally { lock.close(); } }
}
