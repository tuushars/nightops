import test from 'node:test';
import assert from 'node:assert/strict';
import {verifySonar,verifyBranchBaseline} from './verify-sonar.ts';
const env={SONAR_PROJECT_KEY:'demo',SONAR_TOKEN:'mock-only'},branch='fix/one',sha='a'.repeat(40), date='2026-05-01T02:03:04+0000';
const issue={issueId:'original',rule:'typescript:S1116',path:'src/a.ts',line:9,decision:'candidate',reason:'redundant-semicolon'} as const;
const seed={analysisId:'seed-analysis',branchIssueId:'branch-copy'}, base='main';
const analysis={analyses:[{key:'analysis',date,revision:sha}]},gate={projectStatus:{status:'OK'}}, fixed={key:seed.branchIssueId,project:'demo',component:'demo:src/a.ts',rule:issue.rule,status:'CLOSED',resolution:'FIXED',closeDate:date,creationDate:'2026-04-01T00:00:00Z'};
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
  const check=verifySonar(env,branch,sha,issue,seed);
  if (success) {
    assert.deepEqual(await check,{analysisId:'analysis'});
    assert.deepEqual(urls.map(u=>[u.pathname,Object.fromEntries(u.searchParams)]),[
      ['/api/project_analyses/search',{project:'demo',branch,p:'1',ps:'1'}],['/api/qualitygates/project_status',{analysisId:'analysis'}],['/api/issues/search',{componentKeys:'demo',branch,issues:'branch-copy',resolved:'true',ps:'1'}],['/api/project_analyses/search',{project:'demo',branch,p:'1',ps:'1'}]]);
  } else await assert.rejects(check,(e:Error)=>!e.message.includes(env.SONAR_TOKEN));
  assert.equal(urls.length,responses.length);
});
const range={startLine:9,endLine:9,startOffset:6,endOffset:9};
const main={...fixed,key:issue.issueId,branch:base,line:9,textRange:range,status:'OPEN',resolution:null,closeDate:null};
const mapped={...main,key:seed.branchIssueId,branch};
const page=(issues:unknown[],p=1,total=issues.length)=>({issues,paging:{total,pageIndex:p,pageSize:100}});
for (const [label,pages,original,expected] of [
  ['distinct key and exact range',[page([{...mapped,key:'other',textRange:{...range,endOffset:10}},mapped])],main,null],
  ['already closed',[page([{...mapped,status:'CLOSED'}])],main,/No exact branch issue fix evidence/],
  ['different range',[page([{...mapped,textRange:{...range,endOffset:10}}])],main,/identity mismatch/],
  ['different line',[page([{...mapped,line:10}])],main,/identity mismatch/],
  ['different project',[page([{...mapped,project:'wrong'}])],main,/identity mismatch/],
  ['different path',[page([{...mapped,component:'demo:src/b.ts'}])],main,/identity mismatch/],
  ['different rule',[page([{...mapped,rule:'typescript:S7773'}])],main,/identity mismatch/],
  ['invalid main range',[page([mapped])],{...main,textRange:null},/Invalid Sonar issue text range/],
  ['missing branch range',[page([{...mapped,textRange:undefined}])],main,/Invalid Sonar issue text range/],
  ['two matching keys',[page([mapped,{...mapped,key:'other'}])],main,/Ambiguous branch issue match/],
  ['ambiguous on second page',[page([mapped,...Array.from({length:99},(_,n)=>({...mapped,key:`other-${n}`,line:10}))],1,101),page([{...mapped,key:'duplicate-location'}],2,101)],main,/Ambiguous branch issue match/],
  ['incomplete page',[page([mapped],1,2)],main,/Incomplete branch issue search/],
] as const) test(`seed baseline: ${label}`,async t=>{
  const analyses:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    const ref=url.searchParams.get('branch');
    assert.ok(ref===base || ref===branch);
    if(url.pathname.endsWith('/issues/search')) {
      assert.equal(url.searchParams.get('resolved'),'false');
      assert.equal(url.searchParams.get('componentKeys'),env.SONAR_PROJECT_KEY);
      if(ref===base) {assert.equal(url.searchParams.get('issues'),issue.issueId);return Response.json(result(original));}
      assert.equal(url.searchParams.get('issues'),null);
      assert.equal(url.searchParams.get('rules'),issue.rule);
      return Response.json(pages[Number(url.searchParams.get('p'))-1]);
    }
    assert.equal(url.pathname,'/api/project_analyses/search');
    analyses.push(ref);
    return Response.json({analyses:[{revision:sha,date,key:ref===base?'main-analysis':seed.analysisId}]});
  });
  const pending=verifyBranchBaseline(env,branch,sha,issue,base);
  if(expected) await assert.rejects(pending,expected);
  else {assert.deepEqual(await pending,seed);assert.deepEqual(analyses,[branch,base,base,branch]);}
});
for(const ref of [base,branch]) test(`seed rejects superseded ${ref} analysis`,async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    const current=url.searchParams.get('branch');
    if(url.pathname.endsWith('/issues/search')) return Response.json(current===base?result(main):page([mapped]));
    const key=current===ref && ++count>1?'replacement':current===base?'main-analysis':seed.analysisId;
    return Response.json({analyses:[{key,date,revision:sha}]});
  });
  await assert.rejects(verifyBranchBaseline(env,branch,sha,issue,base),/analysis changed/);
});
test('seed refuses a main analysis at a different revision before reading any issues',async t=>{
  const mock=t.mock.method(globalThis,'fetch',async (url:URL)=>{
    assert.equal(url.pathname,'/api/project_analyses/search');
    return Response.json({analyses:[{key:'analysis',date,revision:url.searchParams.get('branch')===base?'c'.repeat(40):sha}]});
  });
  await assert.rejects(verifyBranchBaseline(env,branch,sha,issue,base),/baseline revision mismatch/);
  assert.equal(mock.mock.callCount(),2);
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
    assert.equal(url.searchParams.get('issues'),seed.branchIssueId);
    return Response.json(result(url.searchParams.get('resolved')==='true'?resolved:{...record,status:'OPEN',resolution:null,closeDate:null}));
  });
  assert.deepEqual(await verifySonar(env,branch,sha,nan,seed),{analysisId:'analysis'});
  resolved={...record,rule:'typescript:S1116'};
  await assert.rejects(verifySonar(env,branch,sha,nan,seed),/Branch issue identity mismatch/);
});
test('malformed analysis timestamp is rejected before consulting the gate',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({analyses:[{...analysis.analyses[0],date:null}]}));
  await assert.rejects(verifySonar(env,branch,sha,issue,seed),/Invalid analysis record/);
  assert.equal(fetch.mock.callCount(),1);
});
test('polls stale revision without consulting a gate, then times out',async t=>{
  let now=100000; t.mock.method(Date,'now',()=>now); let reads=0;
  t.mock.method(globalThis,'fetch',async (url:URL)=>{assert.equal(url.pathname,'/api/project_analyses/search'); reads++; now+=300000; return Response.json({analyses:[{...analysis.analyses[0],revision:'b'.repeat(40)}]});});
  await assert.rejects(verifySonar(env,branch,sha,issue,seed),/timeout/); assert.equal(reads,1);
});
