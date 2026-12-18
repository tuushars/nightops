import type { Decision } from './sonar.ts';

// Phase 1 searches Sonar's default branch. Pin that branch before AND after pagination.
export async function pinnedScan(env:NodeJS.ProcessEnv, base:string, sha:string, scan:()=>Promise<Decision[]>) {
  const read = async (path:string,params:Record<string,string>)=>{
    const u = new URL(path,'https://sonarcloud.io'); u.search = new URLSearchParams(params).toString();
    const r = await fetch(u,{redirect:'error',headers:{Authorization:`Bearer ${env.SONAR_TOKEN}`},signal:AbortSignal.timeout(15000)});
    if (!r.ok || !r.body) throw Error('Sonar baseline unavailable');
    let bytes=0; const chunks=[];
    for await (const chunk of r.body) { bytes+=chunk.length;if(bytes>1_000_000)throw Error('Sonar baseline too large');chunks.push(chunk); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  const check = async()=>{
    const project = env.SONAR_PROJECT_KEY!;
    const listing = await read('/api/project_branches/list',{project});
    const primary = listing.branches.filter((b:{isMain:boolean})=>b.isMain===true);
    if(primary.length!==1 || primary[0].name!==base)throw Error('Sonar default branch mismatch');
    const data = await read('/api/project_analyses/search',{project,branch:base,ps:'1'});
    const a=data.analyses?.[0]; if(a?.revision!==sha || typeof a.key!=='string' || !a.key)throw Error('Sonar baseline revision mismatch'); return a.key;
  };
  const id=await check();const issues=await scan();if(await check()!==id)throw Error('Sonar baseline changed');return issues;
}
