import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('CI disables npm install hooks but still runs tests and waits for the Sonar gate', async () => {
  const workflow = await readFile(new URL('./.github/workflows/check.yml', import.meta.url), 'utf8');
  const settings = await readFile(new URL('./sonar-project.properties', import.meta.url), 'utf8');
  const [testJob,sonarJob]=workflow.split(/^ {2}sonar:\n/m);
  assert.match(testJob, /^\s+- run: npm ci --ignore-scripts\n\s+- run: npm run test:coverage$/m);
  assert.match(testJob, /uses: actions\/upload-artifact@[^\s]+\n\s+with:\n\s+name: nightops-lcov\n\s+path: coverage\/lcov\.info\n\s+if-no-files-found: error/);
  assert.match(sonarJob, /^ {4}needs: test$/m);
  assert.match(sonarJob, /uses: actions\/download-artifact@[^\s]+\n\s+with:\n\s+name: nightops-lcov\n\s+path: coverage\n[\s\S]*run: test -s coverage\/lcov\.info\n[\s\S]*uses: SonarSource\/sonarqube-scan-action@/);
  assert.match(settings, /^sonar\.javascript\.lcov\.reportPaths=coverage\/lcov\.info$/m);
  assert.match(settings, /^sonar\.qualitygate\.wait=true$/m);
});
