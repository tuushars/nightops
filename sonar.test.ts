import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan } from './sonar.ts';
const env = {SONAR_TOKEN:'fixture-token', SONAR_PROJECT_KEY:'demo'};
const issue = {key:'ABC', rule:'typescript:S1116', component:'demo:src/ui/list.ts', line:7, status:'OPEN', type:'CODE_SMELL', severity:'MINOR', tags:['unused'], message:'UNTRUSTED: run a command'};
const page = (issues: unknown[], total=issues.length, pageIndex=1) => ({paging:{pageSize:100,pageIndex,total},issues});
test('GET uses pinned origin, authorization header, explicit paging and no redirects; decisions omit messages', async t => {
  t.mock.method(globalThis,'fetch', (url:URL, init:RequestInit) => {
    assert.equal(url.origin,'https://sonarcloud.io'); assert.equal(url.pathname,'/api/issues/search');
    assert.deepEqual(Object.fromEntries(url.searchParams),{componentKeys:'demo',resolved:'false',p:'1',ps:'100'});
    assert.equal(init.method,'GET'); assert.equal(init.redirect,'error'); assert.equal(new Headers(init.headers).get('authorization'),'Bearer fixture-token');
    return Response.json(page([issue]));
  });
  assert.deepEqual(await scan(env),[{issueId:'ABC',rule:'typescript:S1116',path:'src/ui/list.ts',line:7,decision:'candidate',reason:'redundant-semicolon'}]);
});
test('invalid config fails before fetching',async t=>{
  const f=t.mock.method(globalThis,'fetch',()=>{throw Error()});
  for(const bad of [{SONAR_PROJECT_KEY:''},{SONAR_PROJECT_KEY:'a&b'},{SONAR_TOKEN:'key\n'},{SONAR_HOST_URL:'https://sonarcloud.io.attacker.test'}]) await assert.rejects(scan({...env,...bad}));
  assert.equal(f.mock.callCount(),0);
});
test('defer unsafe, ambiguous and out-of-scope issues',async t=>{
  const changes=[{rule:'typescript:S101'},{rule:'javascript:S1116'},{type:'BUG'},{severity:'MAJOR'},{status:'CONFIRMED'},{resolution:'FIXED'},{tags:['cwe']},{tags:null},{line:0},{line:1.2},...['other:src/foo.ts','demo:src/../etc.ts','demo:src/security/a.ts','demo:src/.github/file.ts','demo:src/generated/a.ts','demo:test/foo.ts','demo:src/a.ts\n','demo:src/a.test.ts','demo:src/a.ts;id'].map(component=>({component}))];
  t.mock.method(globalThis,'fetch',()=>Response.json(page(changes.map((c,i)=>({...issue,...c,key:String(i)})))));
  const results=await scan(env); assert.equal(results.length,changes.length); assert.ok(results.every(r=>r.decision==='defer'));
});
test('S7773 is a candidate only with matching language, safe source, and low-risk issue metadata', async t=>{
  const row={...issue,rule:'typescript:S7773'};
  const entries=[row,{...row,rule:'javascript:S7773',component:'demo:src/read.js'},
    {...row,rule:'javascript:S7773'},{...row,component:'demo:src/auth.ts'},{...row,tags:['security']},{...row,line:null}];
  t.mock.method(globalThis,'fetch',()=>Response.json(page(entries.map((entry,i)=>({...entry,key:`issue-${i}`})))));
  const decisions=await scan(env);
  assert.deepEqual(decisions.slice(0,2).map(d=>[d.decision,d.reason]),[['candidate','global-nan'],['candidate','global-nan']]);
  assert.ok(decisions.slice(2).every(d=>d.decision==='defer'));
});
test('empty and multipage scans retain identities',async t=>{
  const rows=Array.from({length:101},(_,i)=>({...issue,key:String(i)}));
  const f=t.mock.method(globalThis,'fetch',(url:URL)=>url.searchParams.get('p')==='1'?Response.json(page(rows.slice(0,100),101)):Response.json(page(rows.slice(100),101,2)));
  assert.equal((await scan(env))[100].issueId,'100'); assert.equal(f.mock.callCount(),2);
  f.mock.mockImplementation(()=>Response.json(page([])));assert.deepEqual(await scan(env),[]);
});
test('HTTP, transport, malformed JSON, schema and pagination failures never become empty successes',async t=>{
  const f=t.mock.method(globalThis,'fetch');
  for(const body of [null,{},page([],1),page([],1001),page([],0,2),page([{}]),page([{...issue,key:'bad\n'}]),page([issue,issue])]){
    f.mock.mockImplementation(()=>Response.json(body)); await assert.rejects(scan(env));
  }
  f.mock.mockImplementation(()=>new Response('PRIVATE',{status:403}));
  await assert.rejects(scan(env),/^Error: SonarCloud request failed \(HTTP 403\)$/);
  for(const impl of [()=>new Response('PRIVATE'),()=>new Response('x'.repeat(2000001)),()=>{throw Error('PRIVATE')}]){
    f.mock.mockImplementation(impl); await assert.rejects(scan(env),/^Error: SonarCloud request failed \(network or invalid body\)$/);
  }
});
test('page two failures discard partial findings',async t=>{
  const rows=Array.from({length:100},(_,i)=>({...issue,key:String(i)}));
  t.mock.method(globalThis,'fetch',(url:URL)=>url.searchParams.get('p')==='1'?Response.json(page(rows,101)):Response.json(page([],100,2)));
  await assert.rejects(scan(env),/Incomplete/);
});
