import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preflight, requireSeedHead, stage, draft } from './publish.ts';

const repo='owner/demo', branch='nightops/'+'a'.repeat(32), sha='1'.repeat(40);
const env={NIGHTOPS_GITHUB_REPO:repo,NIGHTOPS_BASE_BRANCH:'main',GH_TOKEN:'test'};
const head={name:branch,commit:{sha},protected:false};
const pr={state:'open',draft:true,number:7,head:{sha,ref:branch,repo:{full_name:repo}},base:{ref:'main',repo:{full_name:repo}}};
function mock(t:any, ...values:any[]) {
  const calls:{url:string,method:string,body:any}[]=[];
  t.mock.method(globalThis,'fetch',async (url:string, init:any)=>{
    calls.push({url,method:init.method,body:init.body && JSON.parse(init.body)});
    assert.equal(new URL(url).origin,'https://api.github.com'); assert.equal(init.redirect,'error');
    const v=values.shift(); if(v===undefined) throw Error('unexpected request');
    return new Response(JSON.stringify(v),{status:v===null ? 404 : v instanceof Error ? 503 : 200});
  });
  return calls;
}
test('preflight pins origin, default branch and exact base; stage reconciles existing SHA only', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nightops-test-')); t.after(()=>rm(dir,{recursive:true,force:true}));
  const git=(...args:string[])=>execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim();
  git('init','--quiet','--template='); git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--quiet','--allow-empty','-m','test');
  const local=git('rev-parse','HEAD'), meta={full_name:repo,default_branch:'main',archived:false,permissions:{push:true}};
  git('remote','add','origin',`https://github.com/${repo}.git`);
  const calls=mock(t,meta,{commit:{sha:local}},meta,{commit:{sha}},meta,{...head,commit:{sha:local}},meta,head,meta,null,[{type:'creation'}]);
  await preflight(env,dir,local); await assert.rejects(preflight(env,dir,local));
  await stage(env,dir,branch,local); await assert.rejects(stage(env,dir,branch,local));
  await assert.rejects(stage(env,dir,branch,local)); assert.equal(calls.length,11);
  git('remote','set-url','--push','origin','https://example.invalid/other');
  await assert.rejects(preflight(env,dir,local)); assert.equal(calls.length,11);
});
test('stage reads a direct child of the approved base from an originless repair clone',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nightops-target-')); t.after(()=>rm(dir,{recursive:true,force:true}));
  const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const commit=(cwd:string,msg:string)=>git(cwd,'-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--quiet','--allow-empty','-m',msg);
  git(dir,'init','--quiet','--template='); commit(dir,'base'); const base=git(dir,'rev-parse','HEAD');
  const clone=join(dir,'repair'); git(dir,'clone','--quiet','--no-local','.',clone); git(clone,'remote','remove','origin');
  commit(clone,'repair'); const repair=git(clone,'rev-parse','HEAD'); commit(clone,'grandchild'); const grandchild=git(clone,'rev-parse','HEAD');
  git(dir,'remote','add','origin',`https://github.com/${repo}.git`);
  const meta={full_name:repo,default_branch:'main',archived:false,permissions:{push:true}};
  const calls=mock(t,meta,{...head,commit:{sha:repair}},meta,meta,null,meta,{...head,commit:{sha:grandchild}},meta,{...head,commit:{sha:base}},[{type:'update'}]);
  await stage(env,dir,branch,repair,clone,base);
  await assert.rejects(stage(env,dir,branch,grandchild,clone,base));
  // Deleted seed, unrelated head and new protection all block an update before push.
  for(let n=0;n<3;n++) await assert.rejects(stage(env,dir,branch,repair,clone,base));
  assert.equal(calls.length,10);
});
test('seed recovery only reads the existing branch and rejects deleted, changed or protected refs',async t=>{
  const calls=mock(t,head,null,{...head,commit:{sha:'2'.repeat(40)}},{...head,protected:true},{...head,name:'other'});
  await requireSeedHead(env,branch,sha);
  for(let i=0;i<4;i++) await assert.rejects(requireSeedHead(env,branch,sha),/GitHub publication checks failed/);
  assert.deepEqual(calls.map(c=>[c.method,new URL(c.url).pathname]),Array(5).fill(['GET',`/repos/${repo}/branches/${encodeURIComponent(branch)}`]));
});
test('draft reconciles ambiguous creation and never resubmits',async t=>{
  const calls=mock(t,head,[],new Error(),[pr]);
  assert.deepEqual(await draft(env,branch,sha),{url:`https://github.com/${repo}/pull/7`});
  assert.deepEqual(calls.map(c=>c.method),['GET','GET','POST','GET']);
  assert.equal(new URL(calls[1].url).searchParams.get('state'),'all'); assert.equal(calls[2].body.draft,true);
});
test('replay accepts only matching open draft and refuses closed/ready/retargeted/duplicate PRs',async t=>{
  const calls=mock(t,head,[pr],head,[{...pr,state:'closed'}],head,[{...pr,draft:false}],head,[{...pr,base:{...pr.base,ref:'other'}}],head,[pr,pr],{...head,commit:{sha:'2'.repeat(40)}});
  await draft(env,branch,sha); for(let i=0;i<5;i++) await assert.rejects(draft(env,branch,sha));
  await assert.rejects(draft(env,'main',sha)); await assert.rejects(draft(env,branch,'HEAD')); assert.equal(calls.filter(c=>c.method==='POST').length,0); assert.equal(calls.length,11);
});
