import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { repairBytes } from './repair-local.ts';
const demo = fileURLToPath(new URL('./setup/disposable-demo.ts',import.meta.url));
const invoke = (tmp:string,...args:string[]) => spawnSync(process.execPath,[demo,...args],{
  cwd:tmp,env:{...process.env,TMPDIR:tmp,TMP:tmp,TEMP:tmp},encoding:'utf8'
});
test('demo rejects path arguments in either mode before creating any files',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'nightops-demo-test-'));t.after(()=>rm(tmp,{recursive:true,force:true}));
  for(const mode of ['--prepare-only','--run']) {
    for(const path of ['local-name','../escape',join(tmp,'absolute')]) {
      const result=invoke(tmp,mode,path);
      assert.equal(result.status,1);
      assert.match(result.stderr,/custom paths are not accepted/);
      assert.deepEqual(await readdir(tmp),[]);
    }
  }
});
test('disposable target has no remote; behavior tests and lint distinguish the single permitted edit',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'nightops-demo-test-'));t.after(()=>rm(tmp,{recursive:true,force:true}));
  for(let i=0;i<2;i++) {
    const prepared=invoke(tmp,'--prepare-only');
    assert.equal(prepared.status,0,prepared.stderr);
  }
  const dirs=await readdir(tmp);
  assert.equal(dirs.length,2);
  for(const dir of dirs) assert.match(dir,/^nightops-demo-/);
  const cwd=join(tmp,dirs[0],'target');
  const remote=spawnSync('git',['remote'],{cwd,encoding:'utf8'});assert.equal(remote.status,0);assert.equal(remote.stdout,'');
  const check=(mode:string)=>spawnSync(process.execPath,['check.js',mode],{cwd});
  assert.equal(check('test').status,0);assert.equal(check('lint').status,1);
  const source=join(cwd,'src/value.js'),bytes=await readFile(source);
  await writeFile(source,repairBytes(bytes,3,bytes.toString().split('\n')[2].slice(0,-1)));
  assert.equal(check('test').status,0);assert.equal(check('lint').status,0);
  const ci=await readFile(join(cwd,'.github/workflows/check.yml'),'utf8');assert.match(ci,/nightops\/\*\*/);assert.match(ci,/sonar\.scm\.revision=/);
});
