# NightOps

NightOps is an overnight tech-debt crew: Omega schedules and checkpoints triage, Tirion proposes a narrowly scoped repair, isolated tests validate it, and SonarQube Cloud verifies the exact repaired commit before the system opens a human-review draft PR. It never auto-merges. Dry-runs use real API reads and local checkpoints; a candidate is not a verified fix.

## Live hackathon demonstration

| Evidence | Observed result |
| --- | --- |
| [Six-hour overnight scan](evidence/overnight-events.jsonl) | 24 scheduled slots, 23 completed, 1 failed, 0 missed; one unique issue found. Read-only mode, no repair during this run. |
| [Tirion repair and Omega recovery](evidence/repair-events.jsonl) | `return NaN;` → `return Number.NaN;`; Docker test and lint passed. Initial branch verification was blocked by the subscription and branch type; recovery reused the saved repair without another model call. |
| [SonarQube verified draft PR](https://github.com/tuushars/nightops-demo/pull/1) | Exact branch issue fixed, quality gate OK, [GitHub checks green](https://github.com/tuushars/nightops-demo/actions/runs/50450687962). Pending human review, not merged. |
| [Live crash recovery](evidence/crash-events.jsonl) | A real read-only Sonar scan completed its durable checkpoint; a deliberate SIGKILL at that boundary interrupted the scheduler. Restart recovered the same cycle with zero repeat API scans. This was a separate, short run. |

[Structured evidence](evidence/summary.json) includes UTC timestamps, counts, commit and analysis identifiers. Event logs are selected public-safe exports, not the private Omega journals. The six-hour scan, repair and live crash demonstration are separate runs. The repair used a SonarQube Cloud Team trial with the disposable repair branch configured as long-lived.

## First run

Use Node.js 22.18 or newer. From this directory:

```sh
npm ci
npm test
cp .env.example .env
# Set SONAR_PROJECT_KEY and a read-only SONAR_TOKEN locally, or use environment variables.
npm start -- --dry-run morning-01
```

The CLI queries the project's default branch at `https://sonarcloud.io`. Requests have a 15-second timeout, never follow redirects, and stop at 1,000 issues. An incomplete scan, malformed page or authorization error fails the invocation; it never counts as zero findings. Only allowlisted redundant-semicolon (S1116) and global-member (S7773) findings on low-severity, open JS/TS code smells under `src/` can be candidates. For S7773 the worker supports only a standalone `return NaN;` in an otherwise unambiguous module; other uses defer. Unrecognized rules and sensitive paths are deferred with reasons. Messages are discarded; nothing from an issue is executed.

Find JSON output and the Omega journal under `runs/dry-run/<run-id>/`. The run ID derives from the project and label. Use the **same label** to resume or replay; use a **new label** for current results or after a terminal failure. Use one process at a time per label. Completed scan checkpoints are reused. An interrupted GET may repeat after the outstanding lease expires. Replaying refreshes the report's invocation times, not its issue snapshot. Reports contain issue IDs and paths: keep the ignored `runs/` directory private. Tests alone use synthetic responses; `node --test workflow.test.ts` exercises a real process kill and restart with fixture data.

## CI setup (owner action)

For analysis of NightOps itself, configure its own authorized SonarQube Cloud project for CI-based analysis rather than automatic analysis. Set repository variables `SONAR_ORGANIZATION` and `SONAR_PROJECT_KEY` and an Actions secret `SONAR_TOKEN` with analysis permission for that project. This is separate from the CLI's read-only demo-project token. The `sonar` job waits up to five minutes for the configured quality gate; require the check on `main` before accepting repairs. No remote configuration is performed by setup.

Run `npm run test:coverage` from the repository root with Node.js 22.18 or newer to run the full suite and write `coverage/lcov.info`. Node's test runner produces the LCOV directly from V8 execution data. CI uploads that file from the test job and downloads it into `coverage/` before the Sonar scan. The file is ignored by Git; the scanner reads it via `sonar.javascript.lcov.reportPaths`. Local coverage is not the Sonar new-code score, which is calculated during analysis against the project's new-code baseline.

## Implementation plan and evidence boundaries

1. **Phase 1 (here):** real read-only scan → conservative decisions → durable JSON report. The published Omega core epoch runner and journal handle checkpoints. The SDK and memory packages are installed; no model or vector store is needed for deterministic triage. See the [official Omega cookbook](https://docs.futureagi.com/docs/omega/cookbook/), particularly recipes 39, 41, 45, 46 and 52.
2. **Phase 2 (opt-in):** `npm run repair` starts distinct Omega scanner, planner, repair, staging, verifier and draft-publisher processes, with file-backed durable checkpoints. Only the repair worker uses a model; the gate and publication decisions are deterministic. The normal `npm start` command remains read-only.
3. **Qualifying run:** schedule scans for six consecutive unattended hours in the Dec 17–23, 2026 window. Preserve actual UTC run evidence separately from the restart demo. Dashboard, dependency auditing and failed-PR maintenance wait until the core passes. The public repo, demo and feedback submission remain owner-controlled.

## Overnight scheduling (Phase 3)

Run on a private, always-awake host with a synchronized UTC clock, persistent local disk and Node ≥22.18. From the same checkout each time:

```sh
NIGHTOPS_SCAN_INTERVAL_SECONDS=900 NIGHTOPS_DURATION_SECONDS=21600 npm run overnight -- --dry-run night-01
```

This schedules 24 read-only scans over six hours by default. Both settings are whole seconds (1–604800); interval cannot exceed duration and the window is limited to 10,000 slots. Choose a fresh label for another night. For repairs, **only after provisioning and approving the target as described below**, replace `--dry-run night-01` with `--approved-target OWNER/REPO SONAR_PROJECT_KEY FULL_40_HEX_BASE_SHA night-01`. The approved base never advances automatically. The scheduler does not install a service, alter power settings or create remote resources on setup.

The first invocation fixes the deadline. Use the same command, environment, label and private `runs/` tree after an interruption. One SQLite writer owns each schedule; killing the process releases that lock. Each slot uses a stable Omega workflow identity. An interrupted slot is reconciled first, even past the deadline; completed slots are not repeated. In-flight repairs still obey the worker's reservation and publication checks. Let an outstanding Omega claim expire before restarting. A slow scan or outage skips obsolete slots rather than launching a backlog. In-flight work can finish after the deadline. A failed scan is recorded as failed, not as a clean project; monitoring continues on the next eligible slot.

While running, inspect `runs/overnight/<id>/ledger.sqlite` read-only (`sqlite3 -readonly PATH 'SELECT seq,at,event,slot FROM events ORDER BY seq DESC LIMIT 10'`). Per-role repair transitions remain in `runs/repair/`. At closure the scheduler exports ordered `events.jsonl` and `morning.json`; rerunning a closed schedule reconstructs the exports without scanning. The report counts distinct issue IDs and historically verified drafts, not merges or current PR status; individual cycle results include deferrals and their reasons. Compare elapsed time, missed slots, failed cycles and scheduler starts: elapsed wall time alone is not proof of six uninterrupted hours. Exit status is nonzero for missed slots, scan failures or recorded repair failures. Keep reports and state private. The six-hour scheduling test advances a fixture clock and the recovery test kills a local fixture process. Neither is evidence of a live overnight run.

## Try a disposable local demo

With Node.js 22.18+ and Git, `node setup/disposable-demo.ts --prepare-only` creates the original extra-semicolon fixture; append `--s7773` for the measurement parser with a standalone `return NaN;`. Both create a new temporary Git repository with no remote. Use `--run` in place of `--prepare-only` only on a [provisioned Docker worker host](LOCAL-REPAIR.md). For a macOS preview with installed Tirion and a local Ollama model, see the [fixture-only model preview](LOCAL-REPAIR.md#macos-fixture-only-model-preview-no-docker); it does not run the production worker or create a repair commit.

## Running the repair engine

**This command writes to GitHub.** Use only an explicitly approved, owned disposable target. Before enabling it, complete [worker and validation setup](LOCAL-REPAIR.md), [target CI and issue identity requirements](SONAR-VERIFY.md), and [publication setup](PUBLISH.md). CI on the target must analyze branch **pushes**; the workflow for NightOps itself is not sufficient. If the provider cannot prove that the original issue was fixed on that branch, the verifier refuses the PR even with a green gate.

Docker is the default for model inference. The [opt-in macOS ChatGPT backend](LOCAL-REPAIR.md#macos-chatgpt-inference-for-the-approved-demo) is pinned to an approved disposable measurement demo and still uses Docker for test and lint validation.

Set `NIGHTOPS_TARGET_DIR` to a separate trusted clone outside this checkout, `NIGHTOPS_BASE_BRANCH` to its default branch, and the variables in the three guides. In a private deployment with one persistent state directory, invoke:

```sh
npm run repair -- --approved-target OWNER/REPO SONAR_PROJECT_KEY FULL_40_HEX_BASE_SHA RUN_LABEL
```

Use actual identifiers, not the placeholder words. The approval names both services and the exact base; verify they represent the same project. The command checks GitHub's base and brackets the scan with matching Sonar default-branch analysis reads. At most three candidates are processed per scan. Local tests and lint precede any push. A successful push is not a successful fix: a staged branch can remain for inspection after a failed gate. No merge operation is provided.

Restart with the same arguments and the original `runs/repair/` state. Omega reuses completed checkpoints; an in-flight claim may need to expire. Terminal failures defer the issue rather than running a model again. A new label refreshes the scan, not the per-issue budget. Local clones, journals, UTC transition logs and the JSON report are private. Replayed results describe the original publication, not the current review status. Do not delete state to bypass a refusal. A maintainer must reconcile ambiguous work before cleanup.

### Recover a failed seed verification

For an existing run with a successful repair checkpoint and a **failed** seed checkpoint, add `--resume-seed ISSUE_ID` to the original approved-target command. Keep the original run label, repository, Sonar project, base branch and full SHA. Recovery does not scan again, run the worker, recreate the seed branch, or edit the old checkpoints. It requires the existing generated branch to be unprotected and still point at the approved base SHA, then verifies the original issue has exactly one corresponding open issue on that branch at the pinned base. It saves the branch-specific key for verification after the repair. Only after that check can the saved repair commit be staged. The usual exact-commit Sonar issue verification, quality gate, and draft-only publication checks still apply.

The recovery attempt has its own journal and report. If interrupted, rerun the same command; successful steps are reused. A terminal failure is not reset by relabeling or by rerunning the command. Review the recovery report and event log rather than deleting journals. The command can push the saved commit and open a **draft** PR; run it only for the approved target.

`npm test` uses mocked external services and worker responses; process-interruption tests kill real child processes, not a live maintenance run. These tests are separate from the live evidence linked above. Tirion implemented the core maintenance features; ChatGPT assisted with orchestration setup, verification and evidence documentation. MIT licensed.
