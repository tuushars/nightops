import test from 'node:test';
import assert from 'node:assert/strict';
import {verifySonar,verifyBranchBaseline} from './verify-sonar.ts';
const env={SONAR_PROJECT_KEY:'demo',SONAR_TOKEN:'mock-only'},branch='fix/one',sha='a'.repeat(40), date='2026-05-01T02:03:04+0000';
const issue={issueId:'original',rule:'typescript:S1116',path:'src/a.ts',line:9,decision:'candidate',reason:'redundant-semicolon'} as const;
const analysis={analyses:[{key:'analysis',date,revision:sha}]},gate={projectStatus:{status:'OK'}}, fixed={key:issue.issueId,project:'demo',component:'demo:src/a.ts',rule:issue.rule,status:'CLOSED',resolution:'FIXED',closeDate:date,creationDate:'2026-04-01T00:00:00Z'};
const result=(i:unknown)=>({issues:[i],paging:{total:1}});
for (const [name,responses,success] of [
  ['exact match',[analysis,gate,result(fixed),analysis],true],
  ['red gate',[analysis,{projectStatus:{status:'ERROR'}}],false],
  ['missing issue',[analysis,gate,{issues:[],paging:{total:0}}],false],
  ['accepted issue',[analysis,gate,result({...fixed,resolution:'WONTFIX'})],false],
  ['older fix',[analysis,gate,result({...fixed,closeDate:fixed.creationDate})],false],
  ['different branch issue',[analysis,gate,result({...fixed,branch:'main'})],false],
  ['different key',[analysis,gate,result({...fixed,key:'different'})],false],
  ['changed during read',[analysis,gate,result(fixed),{analyses:[]}],false],
  ['API error',[null],false],
] as const) test(name,async t=>{
  const urls:URL[]=[]; t.mock.method(globalThis,'fetch',async (u:URL,init:RequestInit)=>{urls.push(u); assert.equal(u.origin,'https://sonarcloud.io'); assert.equal(init.redirect,'error'); const v=responses[urls.length-1]; if (!v) throw Error(env.SONAR_TOKEN); return Response.json(v);});
  const check=verifySonar(env,branch,sha,issue);
  if (success) {
    assert.deepEqual(await check,{analysisId:'analysis'});
    assert.deepEqual(urls.map(u=>[u.pathname,Object.fromEntries(u.searchParams)]),[
      ['/api/project_analyses/search',{project:'demo',branch,p:'1',ps:'1'}],['/api/qualitygates/project_status',{analysisId:'analysis'}],['/api/issues/search',{componentKeys:'demo',branch,issues:'original',resolved:'true',ps:'1'}],['/api/project_analyses/search',{project:'demo',branch,p:'1',ps:'1'}]]);
  } else await assert.rejects(check,(e:Error)=>!e.message.includes(env.SONAR_TOKEN));
  assert.equal(urls.length,responses.length);
});
for (const [label,record,ok] of [
  ['open', {...fixed,status:'OPEN',resolution:null,closeDate:null},true],
  ['different key',{...fixed,status:'OPEN',key:'branch-copy',resolution:null,closeDate:null},false],
  ['already closed',fixed,false],
] as const) test(`seed baseline: ${label}`,async t=>{
  let reads=0;
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    reads++;assert.equal(url.searchParams.get('branch'),branch);
    if(url.pathname.endsWith('/issues/search')) {assert.equal(url.searchParams.get('resolved'),'false');assert.equal(url.searchParams.get('issues'),issue.issueId);return Response.json(result(record));}
    assert.equal(url.pathname,'/api/project_analyses/search'); return Response.json(analysis);
  });
  const pending=verifyBranchBaseline(env,branch,sha,issue);
  if(ok) assert.deepEqual(await pending,{analysisId:'analysis'});else await assert.rejects(pending);
  assert.equal(reads,ok?3:2);
});
test('S7773 requires the same branch issue and rule in addition to an OK gate',async t=>{
  const nan={...issue,rule:'typescript:S7773'};
  const record={...fixed,branch,rule:nan.rule};
  let resolved=record;
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    if(url.pathname.endsWith('/project_analyses/search')) {
      assert.equal(url.searchParams.get('branch'),branch);
      return Response.json(analysis);
    }
    if(url.pathname.endsWith('/qualitygates/project_status')) {
      assert.equal(url.searchParams.get('analysisId'),'analysis');
      return Response.json(gate);
    }
    assert.equal(url.pathname,'/api/issues/search');
    assert.equal(url.searchParams.get('branch'),branch);
    assert.equal(url.searchParams.get('issues'),nan.issueId);
    return Response.json(result(url.searchParams.get('resolved')==='true'?resolved:{...record,status:'OPEN',resolution:null,closeDate:null}));
  });
  assert.deepEqual(await verifyBranchBaseline(env,branch,sha,nan),{analysisId:'analysis'});
  assert.deepEqual(await verifySonar(env,branch,sha,nan),{analysisId:'analysis'});
  resolved={...record,rule:'typescript:S1116'};
  await assert.rejects(verifySonar(env,branch,sha,nan),/Branch issue identity mismatch/);
});
test('malformed analysis timestamp is rejected before consulting the gate',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({analyses:[{...analysis.analyses[0],date:null}]}));
  await assert.rejects(verifySonar(env,branch,sha,issue),/Invalid analysis record/);
  assert.equal(fetch.mock.callCount(),1);
});
test('polls stale revision without consulting a gate, then times out',async t=>{
  let now=100000; t.mock.method(Date,'now',()=>now); let reads=0;
  t.mock.method(globalThis,'fetch',async (url:URL)=>{assert.equal(url.pathname,'/api/project_analyses/search'); reads++; now+=300000; return Response.json({analyses:[{...analysis.analyses[0],revision:'b'.repeat(40)}]});});
  await assert.rejects(verifySonar(env,branch,sha,issue),/timeout/); assert.equal(reads,1);
});
