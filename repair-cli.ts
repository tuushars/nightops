import { pathToFileURL } from 'node:url';
import { resolve, relative, isAbsolute } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { operate } from './engine.ts';
import { scan } from './sonar.ts';
import { pinnedScan } from './baseline.ts';
import { prepareRepairState, repairLocal } from './repair-local.ts';
import { verifySonar, verifyBranchBaseline } from './verify-sonar.ts';
import { preflight, requireSeedHead, stage, draft } from './publish.ts';
import { selectHostTirion } from './host-tirion.ts';

const usage='Usage: npm run repair -- --approved-target OWNER/REPO SONAR_PROJECT_KEY BASE_SHA RUN_LABEL [--resume-seed ISSUE_ID]';
export async function runRepair(repository:string,project:string,sha:string,label:string,resumeSeedIssue?:string) {
const env=process.env;
if (!repository || repository!==env.NIGHTOPS_GITHUB_REPO || !project || project!==env.SONAR_PROJECT_KEY) throw Error('Target mismatch');
  if(!env.NIGHTOPS_TARGET_DIR || !env.NIGHTOPS_BASE_BRANCH || !env.GH_TOKEN || !env.SONAR_TOKEN)throw Error();
  const target={repository,project,sha,base:env.NIGHTOPS_BASE_BRANCH};
  if(resumeSeedIssue===undefined) selectHostTirion(env,target); // Recovery never selects an inference backend.
  const repo=await realpath(env.NIGHTOPS_TARGET_DIR), home=await realpath('.');
  const inside=(parent:string,child:string)=>{const p=relative(parent,child);return !p || (!p.startsWith('..')&&!isAbsolute(p));};
  if(inside(repo,home)||inside(home,repo))throw Error();
  const statePath=resolve(home,'runs/repair');
  if(resumeSeedIssue!==undefined && !(await lstat(statePath)).isDirectory()) throw Error('Missing repair state');
  const {state:dir}=await prepareRepairState(repo,statePath);
  const {base}=target;
  const report=await operate(dir,label,target,{
    preflight:()=>preflight(env,repo,sha),scan:()=>pinnedScan(env,base,sha,()=>scan(env)),
    seed:async(branch,issue)=>{await stage(env,repo,branch,sha); return verifyBranchBaseline(env,branch,sha,issue,base);},
    verifyExistingSeed:async(branch,issue)=>{await requireSeedHead(env,branch,sha); return verifyBranchBaseline(env,branch,sha,issue,base);},
    repair:(branch,issue)=>repairLocal(repo,sha,branch,issue,dir,env,target),stage:(branch,commit,worktree)=>stage(env,repo,branch,commit,worktree,sha),
    verify:(branch,commit,issue,seed)=>verifySonar(env,branch,commit,issue,seed),draft:(branch,commit)=>draft(env,branch,commit)
  },{resumeSeedIssue});
  return report;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
const [flag,repository,project,sha,label,...extra]=process.argv.slice(2);
const resume=extra.length===2 && extra[0]==='--resume-seed' && /^[\w-]{1,128}$/.test(extra[1]);
if(flag==='--help' && !repository)console.log(usage);
else if(flag!=='--approved-target'||!repository||repository!==process.env.NIGHTOPS_GITHUB_REPO||!project||project!==process.env.SONAR_PROJECT_KEY||!label||(extra.length&&!resume)){console.error(usage);process.exitCode=2;}
else try {
  const report=await runRepair(repository,project,sha,label,resume?extra[1]:undefined);
  console.log(JSON.stringify(report,null,2));
  if(report.decisions.some(d=>d.status==='deferred' && ('reason' in d && /failed|failure/.test(d.reason??''))))process.exitCode=1;
} catch {console.error('Repair run stopped: invalid configuration, unavailable target, or failed preflight/checkpoint. No success is claimed.');process.exitCode=1;}
}
