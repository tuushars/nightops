import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('CI disables npm install hooks but still runs tests and waits for the Sonar gate', async () => {
  const workflow = await readFile(new URL('./.github/workflows/check.yml', import.meta.url), 'utf8');
  const settings = await readFile(new URL('./sonar-project.properties', import.meta.url), 'utf8');
  assert.match(workflow, /^\s+- run: npm ci --ignore-scripts\n\s+- run: npm test$/m);
  assert.match(workflow, /^ {2}sonar:\n {4}needs: test$/m);
  assert.match(settings, /^sonar\.qualitygate\.wait=true$/m);
});
