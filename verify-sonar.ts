import type { Decision } from './sonar.ts';

const host = 'https://sonarcloud.io';
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) && !/\s/.test(v);
const instant = (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(v) ? Date.parse(v) : Number.NaN;

export const verifySonar = (env:NodeJS.ProcessEnv, branch:string, sha:string, issue:Decision) => inspect(env,branch,sha,issue,'fixed');
export const verifyBranchBaseline = (env:NodeJS.ProcessEnv, branch:string, sha:string, issue:Decision) => inspect(env,branch,sha,issue,'open');
async function inspect(env:NodeJS.ProcessEnv, branch:string, sha:string, issue:Decision, phase:'open'|'fixed'):Promise<{analysisId:string}> {
  const project = env.SONAR_PROJECT_KEY, secret = env.SONAR_TOKEN;
  if (!project || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(project) || /\s/.test(project) || !secret || !/^[A-Za-z0-9._~-]{1,512}$/.test(secret) || /\s/.test(secret) || (env.SONAR_HOST_URL !== undefined && ![host,host+'/'].includes(env.SONAR_HOST_URL))) throw Error('Invalid Sonar verification configuration');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || /\s/.test(branch+sha) || !/^[0-9a-f]{40}$/.test(sha) || issue.decision !== 'candidate' || !id(issue.issueId) || !issue.path || !issue.rule) throw Error('Invalid verification target');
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
  async function latest() {
    const d=await get('project_analyses/search',{project,branch,ps:'1',p:'1'});
    if (!Array.isArray(d.analyses) || d.analyses.length>1) throw Error('Invalid analysis response');
    const a:unknown=d.analyses[0]; if (!d.analyses.length) return null;
    if (!obj(a) || !id(a.key) || !Number.isFinite(instant(a.date))) throw Error('Invalid analysis record');
    return {key:a.key,revision:a.revision,date:instant(a.date)};
  }
  for (let n=0;n<60 && Date.now()<deadline;n++) {
    const a=await latest();
    if (a?.revision===sha) {
      if (phase==='fixed') {
        const g=await get('qualitygates/project_status',{analysisId:a.key});
        if (!obj(g.projectStatus) || g.projectStatus.status!=='OK') throw Error('Sonar gate not OK');
      }
      const d=await get('issues/search',{componentKeys:project,branch,issues:issue.issueId,resolved:String(phase==='fixed'),ps:'1'});
      const i=Array.isArray(d.issues) && d.issues.length===1 ? d.issues[0] : null;
      if (!obj(d.paging) || d.paging.total!==1 || !obj(i) || i.key!==issue.issueId || i.project!==project || (i.branch!==undefined && i.branch!==branch) || i.component!==`${project}:${issue.path}` || i.rule!==issue.rule) throw Error('Branch issue identity mismatch');
      if (phase==='open' ? (i.status!=='OPEN' || i.resolution!=null || i.closeDate!=null || !(instant(i.creationDate)<=a.date)) : (i.status!=='CLOSED' || i.resolution!=='FIXED' || instant(i.closeDate)!==a.date || !(instant(i.creationDate)<a.date))) throw Error('No exact branch issue fix evidence');
      const end=await latest();
      if (end?.key!==a.key || end.revision!==sha || end.date!==a.date) throw Error('Branch analysis changed during verification');
      return {analysisId:a.key};
    }
    if (n<59) await new Promise(r=>setTimeout(r,Math.max(0,Math.min(5000,deadline-Date.now()))));
  }
  throw Error('Exact branch analysis not available before timeout');
}
