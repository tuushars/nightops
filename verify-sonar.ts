import type { Decision } from './sonar.ts';

const host = 'https://sonarcloud.io';
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) && !/\s/.test(v);
const instant = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(v) ? Date.parse(v) : Number.NaN;

export type SeedEvidence = {analysisId:string;branchIssueId:string};
type Request = {phase:'open';base:string} | {phase:'fixed';seed:SeedEvidence};
function textRange(issue:Record<string,unknown>) {
  const r=issue.textRange;
  if (!obj(r)) throw Error('Invalid Sonar issue text range');
  const {startLine,endLine,startOffset,endOffset}=r;
  if (typeof startLine!=='number' || typeof endLine!=='number' || typeof startOffset!=='number' || typeof endOffset!=='number' ||
      ![startLine,endLine,startOffset,endOffset].every(Number.isSafeInteger) || startLine!==issue.line ||
      startLine<1 || endLine<startLine || startOffset<0 || endOffset<0 || (startLine===endLine && endOffset<=startOffset)) throw Error('Invalid Sonar issue text range');
  return JSON.stringify([startLine,endLine,startOffset,endOffset]);
}
export const verifySonar = async (env:NodeJS.ProcessEnv, branch:string, sha:string, issue:Decision, seed:SeedEvidence) => {
  const {analysisId}=await inspect(env,branch,sha,issue,{phase:'fixed',seed});
  return {analysisId};
};
export const verifyBranchBaseline = (env:NodeJS.ProcessEnv, branch:string, sha:string, issue:Decision,base:string) => inspect(env,branch,sha,issue,{phase:'open',base});
async function inspect(env:NodeJS.ProcessEnv, branch:string, sha:string, issue:Decision, request:Request):Promise<SeedEvidence> {
  const {phase}=request;
  const project = env.SONAR_PROJECT_KEY, secret = env.SONAR_TOKEN;
  if (!project || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(project) || /\s/.test(project) || !secret || !/^[A-Za-z0-9._~-]{1,512}$/.test(secret) || /\s/.test(secret) || (env.SONAR_HOST_URL !== undefined && ![host,host+'/'].includes(env.SONAR_HOST_URL))) throw Error('Invalid Sonar verification configuration');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || /\s/.test(branch+sha) || !/^[0-9a-f]{40}$/.test(sha) || issue.decision !== 'candidate' || !id(issue.issueId) || !issue.path || !issue.rule) throw Error('Invalid verification target');
  if (request.phase==='open' ? (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(request.base) || /\s/.test(request.base) || request.base===branch || issue.line===null || !Number.isSafeInteger(issue.line) || issue.line<1)
    : (!id(request.seed?.branchIssueId) || !id(request.seed.analysisId))) throw Error('Invalid verification target');
  const component=`${project}:${issue.path}`;
  const deadline = Date.now()+300_000;
  async function get(path:string, query:Record<string,string>) {
    try {
      const left = deadline-Date.now(); if (left<=0) throw Error();
      const url = new URL('/api/'+path,host); url.search = new URLSearchParams(query).toString();
      const r = await fetch(url,{headers:{Authorization:`Bearer ${secret}`,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(Math.min(left,15_000))});
      if (r.status===404 && phase==='open' && path==='project_analyses/search') { await r.body?.cancel(); return {analyses:[]}; }
      if (!r.ok || !r.body) { await r.body?.cancel(); throw Error(); }
      const parts:Uint8Array[]=[]; let size=0; const reader=r.body.getReader();
      for (;;) { const x=await reader.read(); if (x.done) break; size+=x.value.length; if (size>262144) {await reader.cancel(); throw Error();} parts.push(x.value); }
      const data:unknown=JSON.parse(Buffer.concat(parts).toString('utf8')); if (!obj(data)) throw Error(); return data;
    } catch {throw Error('Sonar verification read failed');}
  }
  async function latest(ref=branch) {
    const d=await get('project_analyses/search',{project,branch:ref,ps:'1',p:'1'});
    if (!Array.isArray(d.analyses) || d.analyses.length>1) throw Error('Invalid analysis response');
    const a:unknown=d.analyses[0]; if (!d.analyses.length) return null;
    if (!obj(a) || !id(a.key) || !Number.isFinite(instant(a.date))) throw Error('Invalid analysis record');
    return {key:a.key,revision:a.revision,date:instant(a.date)};
  }
  type Analysis=NonNullable<Awaited<ReturnType<typeof latest>>>;
  function assertUnchanged(start:Analysis,end:Analysis|null) {
    if (end?.key!==start.key || end.revision!==sha || end.date!==start.date) throw Error('Branch analysis changed during verification');
  }
  function checkIdentity(i:unknown,ref:string) {
    if(!obj(i) || !id(i.key) || i.project!==project || (i.branch!==undefined && i.branch!==ref) || i.component!==component || i.rule!==issue.rule) throw Error('Branch issue identity mismatch');
    return i;
  }
  async function exactIssue(ref:string,issueKey:string,resolved:boolean) {
    const d=await get('issues/search',{componentKeys:project,branch:ref,issues:issueKey,resolved:String(resolved),ps:'1'});
    if (!obj(d.paging) || d.paging.total!==1 || !Array.isArray(d.issues) || d.issues.length!==1) throw Error('Branch issue identity mismatch');
    const i=checkIdentity(d.issues[0],ref);
    if(i.key!==issueKey) throw Error('Branch issue identity mismatch');
    return i;
  }
  function checkOpen(i:Record<string,unknown>,a:Analysis) {
    if(i.status!=='OPEN' || i.resolution!=null || i.closeDate!=null || !(instant(i.creationDate)<=a.date)) throw Error('No exact branch issue fix evidence');
  }
  async function resolveSeed(base:string,a:Analysis) {
    const main=await latest(base);
    if(main?.revision!==sha) throw Error('Sonar baseline revision mismatch');
    const original=await exactIssue(base,issue.issueId,false);
    checkOpen(original,main);
    if(original.line!==issue.line) throw Error('Branch issue identity mismatch');
    const expected=textRange(original);
    let total:number|undefined, match:string|undefined;
    const keys=new Set<string>();
    const size=100;
    for(let page=1;;page++) {
      const d=await get('issues/search',{componentKeys:project,branch,rules:issue.rule!,resolved:'false',p:String(page),ps:String(size)});
      if(!obj(d.paging) || !Array.isArray(d.issues)) throw Error('Incomplete branch issue search');
      const count=d.paging.total;
      if(typeof count!=='number' || !Number.isSafeInteger(count) || count<0 || count>1000 || (total!==undefined && total!==count) ||
        d.paging.pageIndex!==page || d.paging.pageSize!==size || d.issues.length!==Math.min(size,count-(page-1)*size)) throw Error('Incomplete branch issue search');
      total=count;
      for (const i of d.issues) {
        if(!obj(i) || !id(i.key) || keys.has(i.key) || i.project!==project || i.rule!==issue.rule || (i.branch!==undefined && i.branch!==branch)) throw Error('Branch issue identity mismatch');
        keys.add(i.key);
        if(i.component!==component || i.line!==issue.line || textRange(i)!==expected) continue;
        if(match!==undefined) throw Error('Ambiguous branch issue match');
        checkOpen(i,a);
        match=i.key;
      }
      if (page*size>=total) break;
    }
    if (!match) throw Error('Branch issue identity mismatch');
    assertUnchanged(main,await latest(base));
    return match;
  }
  for (let n=0;n<60 && Date.now()<deadline;n++) {
    const a=await latest();
    if (a?.revision===sha) {
      let branchIssueId:string;
      if (request.phase==='open') branchIssueId=await resolveSeed(request.base,a);
      else {
        if(a.key===request.seed.analysisId) throw Error('No exact branch issue fix evidence');
        const g=await get('qualitygates/project_status',{analysisId:a.key});
        if (!obj(g.projectStatus) || g.projectStatus.status!=='OK') throw Error('Sonar gate not OK');
        branchIssueId=request.seed.branchIssueId;
        const i=await exactIssue(branch,branchIssueId,true);
        if(i.status!=='CLOSED' || i.resolution!=='FIXED' || instant(i.closeDate)!==a.date || !(instant(i.creationDate)<a.date)) throw Error('No exact branch issue fix evidence');
      }
      assertUnchanged(a,await latest());
      return {analysisId:a.key,branchIssueId};
    }
    if (n<59) await new Promise(r=>setTimeout(r,Math.max(0,Math.min(5000,deadline-Date.now()))));
  }
  throw Error('Exact branch analysis not available before timeout');
}
