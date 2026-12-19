# NightOps

NightOps scans an owned, disposable SonarQube Cloud project and writes a morning triage report. **Phase 1 is read-only.** Dry-run means real API reads and local checkpoints, not simulated issues. A candidate is not a verified fix.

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

Set `NIGHTOPS_TARGET_DIR` to a separate trusted clone outside this checkout, `NIGHTOPS_BASE_BRANCH` to its default branch, and the variables in the three guides. In a private deployment with one persistent state directory, invoke:

```sh
npm run repair -- --approved-target OWNER/REPO SONAR_PROJECT_KEY FULL_40_HEX_BASE_SHA RUN_LABEL
```

Use actual identifiers, not the placeholder words. The approval names both services and the exact base; verify they represent the same project. The command checks GitHub's base and brackets the scan with matching Sonar default-branch analysis reads. At most three candidates are processed per scan. Local tests and lint precede any push. A successful push is not a successful fix: a staged branch can remain for inspection after a failed gate. No merge operation is provided.

Restart with the same arguments and the original `runs/repair/` state. Omega reuses completed checkpoints; an in-flight claim may need to expire. Terminal failures defer the issue rather than running a model again. A new label refreshes the scan, not the per-issue budget. Local clones, journals, UTC transition logs and the JSON report are private. Replayed results describe the original publication, not the current review status. Do not delete state to bypass a refusal. A maintainer must reconcile ambiguous work before cleanup.

`npm test` uses mocked external services and worker responses; process-interruption tests kill real child processes, not a live maintenance run. No live main-branch quality gate, repair, PR or qualifying run is claimed. Tirion and its coding subagents implemented this phase; ChatGPT supplied the initial brief. MIT licensed.
