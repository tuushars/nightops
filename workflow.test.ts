import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from './workflow.ts';

async function temp(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'nightops-test-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

test('SIGKILL after scan checkpoint resumes report without a second scan', async t => {
  const dir = await temp(t);
  // Interrupt at a precise journal boundary, without adding a production crash switch.
  const script = `import { FileOmegaDurableTaskJournalStore as Store } from '@future-agi/omega-core';
    import { run } from './workflow.ts';
    const original = Store.prototype.save;
    Store.prototype.save = async function(record) {
      const saved = await original.call(this, record);
      if (saved.stepId === 'scan' && saved.status === 'succeeded') process.kill(process.pid,'SIGKILL');
      return saved;
    };
    await run(process.argv[1], 'restart', async () => [{issueId:'fixture'}]);`;
  const child = spawnSync(process.execPath, ['--input-type=module','-e', script, dir], {encoding:'utf8', timeout:15000, cwd:new URL('.', import.meta.url)});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const noScan = async () => {throw Error('unexpected scan');};
  const report = await run(dir,'restart',noScan);
  assert.deepEqual(report,{runId:'restart', mode:'dry-run',issues:[{issueId:'fixture'}],issuesFound:1,verifiedFixes:0,qualityGate:'not-run',pullRequests:[]});
  assert.deepEqual(await run(dir,'restart',noScan),report);
  assert.notDeepEqual(await run(dir,'fresh',async()=>[]), report);
});

test('failure never yields a report; fresh run can retry',async t=>{
  const dir = await temp(t);
  await assert.rejects(run(dir,'retry',async()=>{throw Error('private detail');}),/failed at scan/);
  await assert.rejects(run(dir,'retry',async()=>[]));
  assert.ok(await run(dir,'retry-2',async()=>[]));
});
