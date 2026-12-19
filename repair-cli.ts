import { pathToFileURL } from 'node:url';
import { resolve, relative, isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import { operate } from './engine.ts';
import { scan } from './sonar.ts';
import { pinnedScan } from './baseline.ts';
import { prepareRepairState, repairLocal } from './repair-local.ts';
import { verifySonar, verifyBranchBaseline } from './verify-sonar.ts';
import { preflight, stage, draft } from './publish.ts';

const usage='Usage: npm run repair -- --approved-target OWNER/REPO SONAR_PROJECT_KEY BASE_SHA RUN_LABEL';
export async function runRepair(repository:string,project:string,sha:string,label:string) {
const env=process.env;
if (!repository || repository!==env.NIGHTOPS_GITHUB_REPO || !project || project!==env.SONAR_PROJECT_KEY) throw Error('Target mismatch');
  if(!env.NIGHTOPS_TARGET_DIR || !env.NIGHTOPS_BASE_BRANCH || !env.GH_TOKEN || !env.SONAR_TOKEN)throw Error();
  const repo=await realpath(env.NIGHTOPS_TARGET_DIR), home=await realpath('.');
  const inside=(parent:string,child:string)=>{const p=relative(parent,child);return !p || (!p.startsWith('..')&&!isAbsolute(p));};
  if(inside(repo,home)||inside(home,repo))throw Error();
  const {state:dir}=await prepareRepairState(repo,resolve(home,'runs/repair'));
  const base=env.NIGHTOPS_BASE_BRANCH;
  const report=await operate(dir,label,{repository,project,sha,base},{
    preflight:()=>preflight(env,repo,sha),scan:()=>pinnedScan(env,base,sha,()=>scan(env)),
    seed:async(branch,issue)=>{await stage(env,repo,branch,sha); return verifyBranchBaseline(env,branch,sha,issue);},
    repair:(branch,issue)=>repairLocal(repo,sha,branch,issue,dir,env),stage:(branch,commit,worktree)=>stage(env,repo,branch,commit,worktree,sha),
    verify:(branch,commit,issue)=>verifySonar(env,branch,commit,issue),draft:(branch,commit)=>draft(env,branch,commit)
  });
  return report;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
const [flag,repository,project,sha,label,...extra]=process.argv.slice(2);
if(flag==='--help' && !repository)console.log(usage);
else if(flag!=='--approved-target'||!repository||repository!==process.env.NIGHTOPS_GITHUB_REPO||!project||project!==process.env.SONAR_PROJECT_KEY||!label||extra.length){console.error(usage);process.exitCode=2;}
else try {
  const report=await runRepair(repository,project,sha,label);
  console.log(JSON.stringify(report,null,2));
  if(report.decisions.some(d=>d.status==='deferred' && ('reason' in d && /failed|failure/.test(d.reason??''))))process.exitCode=1;
} catch {console.error('Repair run stopped: invalid configuration, unavailable target, or failed preflight/checkpoint. No success is claimed.');process.exitCode=1;}
}
