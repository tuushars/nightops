import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
test('CLI requires explicit dry-run and fails closed without credentials', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'nightops-cli-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const invoke = (...args:string[]) => spawnSync(process.execPath, [cli,...args], {cwd,env:{},encoding:'utf8'});
  assert.equal(invoke('--help').status, 0);
  assert.equal(invoke('--apply','demo').status, 2);
  const r = invoke('--dry-run','demo');
  assert.equal(r.status,1);
  assert.match(r.stderr,/Invalid SONAR_PROJECT_KEY/);
  assert.equal(r.stdout,'');
});
