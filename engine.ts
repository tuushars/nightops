import { createHash } from 'node:crypto';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from '@future-agi/omega-core';
import { defineHarness, type HarnessHandle } from '@future-agi/omega-sdk';
import type { Decision } from './sonar.ts';
import type { SeedEvidence } from './verify-sonar.ts';

export interface Target { repository:string; project:string; base:string; sha:string }
export interface Ports {
  preflight():Promise<void>; scan():Promise<Decision[]>;
  repair(branch:string, issue:Decision):Promise<{sha:string,worktree:string}>;
  seed(branch:string,issue:Decision):Promise<SeedEvidence>;
  verifyExistingSeed?(branch:string,issue:Decision):Promise<SeedEvidence>;
  stage(branch:string,sha:string,worktree:string):Promise<void>;
  verify(branch:string,sha:string,issue:Decision,seed:SeedEvidence):Promise<{analysisId:string}>;
  draft(branch:string,sha:string):Promise<{url:string}>;
}
const key = (...parts:string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// All persisted role outputs are selected fields. Never journal subprocess output or env.
export async function operate(dir:string,label:string,target:Target,ports:Ports, options:{resumeSeedIssue?:string}={}) {
  const resume=options.resumeSeedIssue;
  if (resume!==undefined && (!/^[\w-]{1,128}$/.test(resume) || !ports.verifyExistingSeed)) throw Error('Invalid seed recovery request');
  const {repository,project,base,sha} = target;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[\w.:-]+$/.test(project) || !/^[\w./-]+$/.test(base) || !/^[0-9a-f]{40}$/.test(sha) || !/^[\w-]{1,64}$/.test(label)) throw Error('Invalid target or run label');
  const identity = key('v2-branch-baseline',repository.toLowerCase(),project,base,sha);
  const runId = key(identity,label);
  if (resume===undefined) await mkdir(dir,{recursive:true,mode:0o700});
  // A local OS-backed writer lock expires when the process dies. One state root per deployment.
  const lock = new DatabaseSync(join(dir,'operator.sqlite'));
  const since = Date.now();
  let harness:HarnessHandle | undefined;
  try {
    lock.exec('BEGIN IMMEDIATE');
    const journalFor=(scope:string,name:string)=>new FileOmegaDurableTaskJournalStore(join(dir,`${scope}-${name}.jsonl`));
    async function checkpoint(scope:string,name:string,status:'succeeded'|'failed') {
      const records=await journalFor(scope,name).list();
      const [record]=records;
      if(records.length!==1 || record.taskId!==name || record.epochId!==scope || record.stepId!==name ||
        record.stepKind!=='activity' || record.status!==status) throw Error('Required seed recovery checkpoint is unavailable');
      return record.result;
    }
    const recoveryScope=resume===undefined?undefined:key(identity,resume);
    let saved: {issue:Decision;sha:string;worktree:string}|undefined;
    if(resume!==undefined && recoveryScope!==undefined) {
      const scanned=await checkpoint(runId,'scanner','succeeded') as Decision[];
      const planned=await checkpoint(runId,'planner','succeeded') as string[];
      const matches=scanned.filter(i=>i.issueId===resume);
      if(matches.length!==1 || matches[0].decision!=='candidate' || !planned.includes(resume)) throw Error('Issue not in the saved repair plan');
      const repair=await checkpoint(recoveryScope,'repair','succeeded') as {sha:string;worktree:string};
      if(typeof repair?.sha!=='string' || !/^[0-9a-f]{40}$/.test(repair.sha) || repair.sha===sha || typeof repair.worktree!=='string' || !repair.worktree) throw Error('Invalid saved repair');
      await checkpoint(recoveryScope,'seed','failed');
      saved={issue:matches[0],sha:repair.sha,worktree:repair.worktree};
    }
    await ports.preflight();
    harness=await defineHarness({name:'nightops-maintenance',sandbox:'local'}).start();
    async function role<T>(scope:string,name:string,fn:()=>Promise<T>):Promise<T> {
      const journal = journalFor(scope,name);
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
          const safe=['Sonar gate not OK','No exact branch issue fix evidence','Branch analysis changed during verification','Exact branch analysis not available before timeout','Sonar verification read failed','GitHub publication checks failed','Invalid worker response','Rejected semicolon repair','Sonar baseline revision mismatch','Sonar baseline changed','Branch issue identity mismatch','Invalid Sonar issue text range','Incomplete branch issue search','Ambiguous branch issue match','Docker validation: test failed','Docker validation: lint failed'];
          await log('failed',safe.includes(message)?message:`${name} refused or failed`);
          throw Error(`${name} refused or failed`);
        }
      }}]}).catch(()=>{ throw Error(`${name} refused or failed`); });
      if (receipt.status !== 'succeeded') throw Error(`${name} refused or failed`);
      if(!executed)await log('checkpoint-reused');
      return receipt.steps[0].result as T;
    }
    const issues = saved?[saved.issue]:await role(runId,'scanner',ports.scan);
    const plan = saved?[saved.issue.issueId]:await role(runId,'planner',async()=>issues.filter(i=>i.decision==='candidate').sort((a,b)=>a.issueId.localeCompare(b.issueId)).map(i=>i.issueId).slice(0,3));
    const decisions = [];
    for (const issue of issues) {
      if (!plan.includes(issue.issueId)) { decisions.push({issueId:issue.issueId,status:'deferred',reason:issue.decision==='candidate'?'run candidate limit':issue.reason}); continue; }
      const scope = key(identity,issue.issueId);
      const branch = `nightops/${key(repository.toLowerCase(),project,issue.issueId).slice(0,32)}`;
      try {
        const {sha:commit,worktree} = saved??await role(scope,'repair',async()=>{
          const r = await ports.repair(branch,issue);
          if (!/^[0-9a-f]{40}$/.test(r.sha) || r.sha===sha) throw Error();
          return {sha:r.sha,worktree:r.worktree};
        });
        // One durable recovery attempt for this issue and saved commit. Never
        // retry the seed writer or change the original terminal checkpoint.
        const seed = saved
          ? await role(key(scope,commit,'branch-issue-v1'),'seed-recovery',async()=>{await ports.preflight(); return ports.verifyExistingSeed!(branch,issue);})
          : await role(scope,'seed',async()=>{await ports.preflight(); return ports.seed(branch,issue);});
        const {analysisId,branchIssueId}=seed;
        if (![analysisId,branchIssueId].every(v=>typeof v==='string' && /^[\w-]{1,128}$/.test(v) && !/\s/.test(v))) throw Error('checkpoint failure');
        await role(scope,'stage',async()=>{await ports.preflight(); await ports.stage(branch,commit,worktree); return true;});
        const analysis = await role(key(scope,commit,analysisId,branchIssueId),'verifier',()=>ports.verify(branch,commit,issue,{analysisId,branchIssueId}));
        const pr = await role(scope,'publisher',async()=>{await ports.preflight();return ports.draft(branch,commit);});
        decisions.push({issueId:issue.issueId,status:'pending-review',branch,commit,branchIssueId,baselineAnalysisId:analysisId,analysisId:analysis.analysisId,url:pr.url});
      } catch (e) { decisions.push({issueId:issue.issueId,status:'deferred',reason:e instanceof Error && /^(repair|seed|seed-recovery|stage|verifier|publisher) refused or failed$/.test(e.message)?e.message:'checkpoint failure'}); }
    }
    const report = {mode:'repair',runId,baseSha:sha,started:new Date(since).toISOString(),finished:new Date().toISOString(),durationMs:Date.now()-since,decisions};
    const file = join(dir,saved?`${runId}-${key(saved.issue.issueId)}-seed-recovery-report.json`:`${runId}-report.json`);
    await writeFile(file+'.tmp',JSON.stringify(report,null,2)+'\n',{mode:0o600}); await rename(file+'.tmp',file);
    return report;
  } finally { try { await harness?.stop(); } finally { lock.close(); } }
}
