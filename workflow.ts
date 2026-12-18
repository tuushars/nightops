import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from '@future-agi/omega-core';

/** A run ID identifies one immutable target/scan. Use a fresh ID to refresh. */
export async function run(stateDirectory: string, runId: string, scanner: () => Promise<any>) {
  if (typeof runId !== 'string' || !runId.trim() || runId !== runId.trim() || runId.length > 256 || /[\x00-\x1f\x7f]/.test(runId)) throw new Error('Invalid run ID');
  await mkdir(stateDirectory, {recursive: true, mode: 0o700});
  const key = createHash('sha256').update(runId).digest('hex');
  const journal = new FileOmegaDurableTaskJournalStore(join(stateDirectory, `${key}.jsonl`));
  const receipt = await runOmegaDurableTaskEpoch({taskId: 'nightops-phase1-v1', epochId: runId, journal, steps: [
    {stepId: 'scan', stepKind: 'activity', handler: async () => {
      // Only the configured scanner's sanitized decisions belong in a checkpoint.
      try {
        const issues = await scanner();
        if (!Array.isArray(issues)) throw new Error();
        return {result: issues};
      } catch { throw new Error('Scanner failed; no report produced'); }
    }},
    {stepId: 'report', stepKind: 'activity', handler: ({priorResults}) => {
      const issues = priorResults.scan;
      if (!Array.isArray(issues)) throw new Error('Invalid scan checkpoint');
      return {result: {runId, mode: 'dry-run', issues, issuesFound: issues.length, verifiedFixes: 0, qualityGate: 'not-run', pullRequests: []}};
    }},
  ]});
  if (receipt.status !== 'succeeded') throw new Error(`Dry-run failed at ${receipt.steps.find(s => s.status === 'failed')?.stepId ?? 'unknown step'}`);
  return receipt.steps[1].result;
}
