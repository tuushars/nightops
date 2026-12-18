import { overnight, type Schedule } from './overnight.ts';
import { runRepair } from './repair-cli.ts';
import { run } from './workflow.ts';
import { scan } from './sonar.ts';
import { join } from 'node:path';
const usage='npm run overnight -- --dry-run LABEL | --approved-target OWNER/REPO PROJECT BASE_SHA LABEL';
const args=process.argv.slice(2), env=process.env;
const project=env.SONAR_PROJECT_KEY;
try {
  if(args.length===1 && args[0]==='--help') console.log(usage);
  else {
    const repair=args[0]==='--approved-target';
    if (!project || !env.SONAR_TOKEN || !(repair ? args.length===5 && args[1]===env.NIGHTOPS_GITHUB_REPO && args[2]===project && /^[0-9a-f]{40}$/.test(args[3]) && env.NIGHTOPS_BASE_BRANCH && env.NIGHTOPS_TARGET_DIR && env.GH_TOKEN : args[0]==='--dry-run' && args.length===2)) throw Error();
    const config:Schedule={mode:repair?'repair':'dry-run',target:repair?[args[1],project,args[3],env.NIGHTOPS_BASE_BRANCH!]:[project],label:args.at(-1)!,interval:Number(env.NIGHTOPS_SCAN_INTERVAL_SECONDS??900),duration:Number(env.NIGHTOPS_DURATION_SECONDS??21600)};
    const report=await overnight('runs/overnight',config,async label=>{
      if(repair) return await runRepair(args[1],project,args[3],label);
      return await run(join('runs','overnight-scans',label),label,()=>scan(env));
    });
    console.log(JSON.stringify({id:report.id,report:join('runs','overnight',report.id,'morning.json')}));
    if(report.failedCycles || report.missedSlots || report.cycles.some(c=>c.result?.decisions?.some((d:{reason?:string})=>/failed|failure/.test(d.reason??'')))) process.exitCode=1;
  }
} catch { console.error(`Overnight run refused or interrupted. Check configuration, state and active scheduler. Usage: ${usage}`);process.exitCode=1; }
