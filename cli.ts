import { createHash } from 'node:crypto';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { scan } from './sonar.ts';
import { run } from './workflow.ts';

const usage = 'Usage: npm start -- --dry-run RUN_LABEL';
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length !== 2 || args[0] !== '--dry-run' || !/^[a-zA-Z0-9_-]{1,64}$/.test(args[1])) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const project = process.env.SONAR_PROJECT_KEY;
  const id = createHash('sha256').update(JSON.stringify(['v1', project, args[1]])).digest('hex');
  const dir = join('runs', 'dry-run', id);
  const started = new Date();
  let scanFailure: string | undefined;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const result = await run(dir, id, async () => {
      try { return await scan(process.env); }
      catch (error) {
        // scan emits fixed diagnostics only, never a provider body or credential.
        scanFailure = error instanceof Error ? error.message : 'Scan failed';
        throw error;
      }
    });
    const report = JSON.stringify({result, invocationStarted: started.toISOString(), invocationFinished: new Date().toISOString(), invocationDurationMs: Date.now() - started.getTime()}, null, 2);
    const tmp = join(dir, `${process.pid}.tmp`);
    await writeFile(tmp, report + '\n', { mode: 0o600 });
    await rename(tmp, join(dir, 'report.json'));
    console.log(report);
  } catch {
    console.error(JSON.stringify({runId: id, at: new Date().toISOString(), status: 'failed', reason: scanFailure ?? 'Workflow or report storage failed'}));
    process.exitCode = 1;
  }
}
