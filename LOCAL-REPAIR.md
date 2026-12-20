# Local repair: operator contract

`repairLocal` works on one approved `nightops/<32 lowercase hex>` branch and pinned base commit in a **new local clone**. It never pushes, changes the source checkout, or shares its Git directory. Uncommitted, ignored and untracked source files are not inputs. Its returned `worktree` path is the checkout containing the commit; use it, not the original repository, to read that commit.

## Provision first (no automatic pulls or installs)

Use a trusted single-user host with local Git, a local Docker daemon available through the CLI's default socket, and a private state directory (`0700`) outside the target. The state path and its existing ancestors must use their canonical absolute locations (a relative path is resolved against the working directory); symlink aliases, `..` components, and overlap with the canonical source checkout are refused before creating directories. The state directory must be owned by the operator. The worker checks the checkout and snapshot paths before use and refuses symlinked or multiply linked source files. These checks assume no untrusted host process can mutate the worker's private directories concurrently. The host CLI environment has only fixed PATH, HOME, locale and Git settings; no host provider settings, Docker context or credential helpers are supplied. Provision these three environment variables:

| Variable | Required value |
|---|---|
| `NIGHTOPS_TIRION_IMAGE` | Locally loaded trusted Linux image referenced by `name@sha256:<64 lowercase hex>`, with GNU `timeout` and `tirion` on PATH, a nonsecret preconfigured Build provider/model, and writable temporary HOME support. Pin the digest only after reviewing the image. |
| `NIGHTOPS_MODEL_NETWORK` | Dedicated Docker **internal** network named `nightops-model-<suffix>`. Connect only the worker and an administrator-controlled model endpoint to it. Use a credentialless local inference endpoint, or a narrow model-only gateway which keeps its own upstream credentials. Never attach developer services, host proxies or unrestricted forwarders. The worker verifies Docker reports `Internal=true`; it cannot attest peer behavior. |
| `NIGHTOPS_CHECK_IMAGE` | Locally loaded trusted `name@sha256:…` Linux image with GNU `timeout`, Node, npm and all tools/dependencies needed to run this specific project's scripts offline. No model settings or secrets. |

Both images must work as numeric user/group `65534:65534` with HOME `/tmp`, a read-only root and no credentials, credential volumes or implicit writable image volumes. Preconfigure the model endpoint and exact model in the worker image's nonsecret provider settings; the application does not install Tirion, authenticate it or guess which provider you own. Run only against an owned disposable repo **already reviewed for committed secrets and meaningful `test` and `lint` scripts**. Checks see its tracked contents. This worker cannot establish that the scripts are good tests. Use a trusted target Git configuration and a case-sensitive checkout or a repository free of filesystem name aliases.

## Build and exercise the disposable worker

From this repository, use `setup/worker` as the **only** Docker build context. Place a trusted vendor-supplied Linux Tirion executable for the intended architecture at `setup/worker/tirion-linux`; obtain its expected SHA-256 independently from your approved release record. Do not copy a macOS executable, your Tirion home or a login token. Copy `settings.example.toml` to `user-settings.toml` in that directory, replace the model ID and review the local endpoint. The sample targets Ollama's native `/api` endpoint. Pin the served model artifact on the endpoint as well. Record the exact settings, platform, base digest and executable checksum with the image release. No language-package install or binary download is part of the Dockerfile.

Use a trusted Git/coreutils-equipped Debian/glibc base without volumes; the demo check image can be the official Debian-based Node image pinned by registry digest (no additional dependencies). Set `BASE` and `NIGHTOPS_CHECK_IMAGE` to reviewed `repository@sha256:...` references, `TIRION_SHA256` to the expected checksum and `WORKER_TAG` to a tag in a private registry you control. Run the following **provisioning**, not during a repair:

```sh
docker build --network=none --build-arg BASE="$BASE" --build-arg TIRION_SHA256="$TIRION_SHA256" -t "$WORKER_TAG" setup/worker
docker push "$WORKER_TAG"  # record the registry manifest digest, not the local image ID
# Set NIGHTOPS_TIRION_IMAGE to the pushed repository@sha256:<reported digest>.
export NIGHTOPS_TIRION_IMAGE NIGHTOPS_CHECK_IMAGE
docker pull "$NIGHTOPS_TIRION_IMAGE" && docker pull "$NIGHTOPS_CHECK_IMAGE"
export NIGHTOPS_MODEL_NETWORK=nightops-model-demo
docker network create --internal "$NIGHTOPS_MODEL_NETWORK"
```

Start a reviewed credentialless local inference service with its model already loaded, binding inside its container, on **only** this network with `--network-alias nightops-model`, no published ports and no upstream credentials. Check its service logs and `docker network inspect "$NIGHTOPS_MODEL_NETWORK"` before continuing. Do not connect a general-purpose or Internet-connected container. To check the worker profile without inference:

```sh
docker run --rm --pull=never --network none --read-only --tmpfs /tmp:mode=1777 --user 65534:65534 --entrypoint tirion "$NIGHTOPS_TIRION_IMAGE" config validate
```

With host Node ≥22.18 and Git, `node setup/disposable-demo.ts --prepare-only` creates a fresh local fixture without invoking Docker. The command prints a fresh private directory created under the system temporary directory. It accepts no destination path. To keep the prepared fixture, move the printed directory to a location you control after the command finishes. Its `target/` is a separate Git repository with no remote. Median tests cover odd/even inputs, numeric ordering, immutability and invalid data. The extra semicolon and TODO are intentional; your actual Sonar profile determines which are reported. The included `.github/workflows/check.yml` independently runs tests/lint and Sonar on `main` and generated branch pushes, so lint failure cannot suppress the seed analysis. Only after explicit owner approval, configure the disposable project for named branches and CI analysis, configure the variables and scanner secret in SONAR-VERIFY.md/README.md, and connect the reviewed target to its own repository. Do not add secrets to the checkout. Its `npm test` passes and `npm run lint` initially rejects `;;`. On a provisioned host, `node setup/disposable-demo.ts --run` creates a new fixture and invokes the real repair adapter with a synthetic candidate (one model request at most). No GitHub/Sonar account, target checkout, push or draft PR is used. On success inspect `git -C '<printed worktree>' show HEAD` for the one-semicolon deletion; the fixture's original `target` remains unchanged. A refusal or missing digest, model, daemon or dependency is **not** a successful demo. Preserve failed evidence until reviewed, then remove only the printed demo directory. Stop and remove your disposable model container before `docker network rm nightops-model-demo`.

### Measurement fixture (S7773)

The default demo above is unchanged. To seed the measurement parser instead, run:

```sh
node setup/disposable-demo.ts --prepare-only --s7773
# On the provisioned Docker host, create another fresh fixture and run the real worker:
node setup/disposable-demo.ts --run --s7773
```

The fixture parses signed millimetre readings and returns a missing-value sentinel for malformed input. `target/src/measurement.js` contains a single standalone `return NaN;` on line 5; its module has no `Number` or other `NaN` identifier. Behavior tests pass before and after the repair; local lint fails before and passes after `return Number.NaN;`. The fixture uses a synthetic candidate without contacting Sonar or entering the publication workflow; its local checks are not a Sonar quality gate. On successful Docker execution, inspect `git -C '<returned worktree>' show HEAD` for the one-line change. The fixture's `target` stays unchanged, and there is no network destination for Git.

### macOS: fixture-only model preview (no Docker)

Use a trusted installed Tirion CLI on `PATH` and a reviewed, already-running Ollama service at `127.0.0.1:11434` with an installed local model. The demo does not download anything or start a service.

```sh
NIGHTOPS_HOST_TIRION_BIN='/absolute/path/to/tirion' \
  NIGHTOPS_DEMO_MODEL='<installed-local-model>' node setup/disposable-demo.ts --run-host
```

Use the absolute path to your trusted Tirion installation. Symlinks are resolved; the target must be a regular executable owned by you or root and not writable by group or others. The preview does not search your shell’s `PATH`; Tirion receives only `/usr/bin:/bin:/usr/sbin:/sbin`.

This only accepts the bundled measurement fixture, never a target path, and never replaces the production Docker worker. Tirion starts in a fresh empty working directory with a temporary HOME and Tirion home, a loopback-only provider (`TIRION_OFFLINE=1`), hooks disabled, and no configured MCP servers or plugins. The launch does not read or edit your Tirion settings or inherit shell credentials. It refuses a temporary directory inside a Git repository or under a shared Tirion settings file. `--hooks-config` and `--mcp-config` add entries rather than suppressing configured entries. The CLI denies all tools and subagents and requires `--shell-sandbox required`; this flag is a requirement for shell commands, **not** whole-process isolation like Docker. The only task prompt is the fixed synthetic statement; the model never gets the fixture checkout.

On success, the same planner and exact reply validator as the production worker produce a `host-preview/` copy under the printed disposable directory; the demo runs the bundled behavior tests and lint locally on that copy. Compare `target/src/measurement.js` and `host-preview/src/measurement.js` in that directory with `diff -u`. No repair commit, Sonar or GitHub call is made. An unavailable model, CLI/sandbox refusal, or invalid response fails; there is no fallback. Remove only the printed directory when done.

### macOS: ChatGPT inference for the approved demo

The normal `repair` command can opt into native Tirion **for model inference only**, and only for `javascript:S7773` in `src/measurement.js` on the explicitly approved disposable repository, Sonar project and base commit. The Docker model worker remains the default. The host backend does not need Ollama, `NIGHTOPS_TIRION_IMAGE` or `NIGHTOPS_MODEL_NETWORK`, but **still requires the local Docker daemon and a locally loaded digest-pinned `NIGHTOPS_CHECK_IMAGE`**. It checks that the image is present before inference and runs both validation commands in the same read-only, network-disabled containers as the default backend.

Keep the regular GitHub, target clone, and Sonar configuration from [the README](README.md#running-the-repair-engine). In the operator's terminal, with the actual approved identifiers and supported ChatGPT model ID:

```sh
export NIGHTOPS_MODEL_WORKER=macos-chatgpt
export NIGHTOPS_HOST_TIRION_BIN="$(command -v tirion)"
export NIGHTOPS_HOST_APPROVED_TARGET="$NIGHTOPS_GITHUB_REPO $SONAR_PROJECT_KEY $APPROVED_BASE_SHA"
export NIGHTOPS_CHATGPT_MODEL='<model-id-on-your-ChatGPT-plan>'
export NIGHTOPS_CHATGPT_ACCOUNT_ID='<saved-ChatGPT-account-id>'
npm run repair -- --approved-target "$NIGHTOPS_GITHUB_REPO" "$SONAR_PROJECT_KEY" "$APPROVED_BASE_SHA" demo-01
```

Use the `id` from the saved **ChatGPT** provider's `authentication.primary` (`source = "oauth"`, `scope = "user"`), not the provider profile name, token, or email address. Set `NIGHTOPS_CHATGPT_TIRION_HOME` to the original absolute Tirion home only if it is not `~/.tirion`. Alternatively, unset `NIGHTOPS_CHATGPT_ACCOUNT_ID` and point `NIGHTOPS_CHATGPT_AUTH_FILE` at an existing private, absolute Codex CLI ChatGPT login file. Set exactly one source. Do not copy, export, paste or commit token contents. The launcher creates a fresh configuration for `openai_codex` using the selected account reference, not the existing provider profile's settings or fallback routes. Tirion reads the saved session itself; an expired or inaccessible login fails closed. A native saved account may be refreshed by Tirion in the original account store.

The native process starts from an empty temporary workspace outside the checkout, with a fresh HOME and Tirion home. It rejects inherited Git or shared Tirion settings, disables hooks, configures no MCP servers or plugins, and receives no GitHub/Sonar tokens or inherited provider variables. It gets the same fixed synthetic prompt as Docker and denies all agent tools and subagents. `--shell-sandbox required` is defense in depth for shell execution, **not** whole-process confinement: only use a trusted installed Tirion binary on a trusted Mac. Output must match the authorized JSON string exactly; no fallback runs on host failure. This is separate from the Ollama-powered fixture-only preview above.

The `repair` command can stage a seed and patch and open a draft **only through the existing branch baseline, exact-commit Sonar verification and quality gate**. It never merges. Unset `NIGHTOPS_MODEL_WORKER` to return to the default Docker model worker.

## Exactly what runs

The worker uses `--mode build --access manual --shell-sandbox external --prompt-permission-mode fail-on-ask --deny-tool '*' --no-subagents --no-memory-auto-save --in-process --ephemeral --max-model-requests 1 --max-output-tokens 512 --timeout 90 --format text --prompt <fixed task and synthetic line>`. External isolation is furnished by Docker, not optional best-effort confinement. **No repository mount, source bytes, issue text, filename or credential goes to Tirion.** For S1116 the prompt presents `statement();;` or `;` and accepts only the JSON string `"statement();"` or `""`, respectively. For S7773 it presents `return NaN;` and accepts only the JSON string `"return Number.NaN;"`. The controller validates the response and applies its preplanned edit, never writes model output directly. Unsupported source or line shapes, invalid UTF-8, oversized sources and wrong answers defer. There is no fallback that silently generates a commit without the model.

In the fresh clone with origin removed and hooks disabled, the controller checks the base bytes, index bytes and exact single staged path. Only a single redundant trailing ASCII semicolon may disappear, or `Number.` may be inserted before the sole global `NaN` in a standalone return on the specified line of a supported JS/TS module. The S7773 planner rejects potential shadowing conservatively, including any `Number` or additional `NaN` identifier in the module. Line endings and whitespace are preserved. Symlinks, submodules, executable repair targets, tracked `.gitattributes`, sensitive paths and unsupported names fail closed. The check containers mount **only a read-only export of the staged index** at `/project` (no `.git`), one container per command: `npm --offline run test`, then `npm --offline run lint`, both with `--network none`. A missing script, missing dependency, timeout or nonzero exit blocks the commit. Projects that require writing beside source must adapt their scripts to write temporary output under `/tmp`, not relax the mount.

Every container uses `--pull=never`, read-only root, no extra mounts beyond those described, no capabilities, no-new-privileges, 1 CPU, 512 MiB RAM, 96 PIDs and a 128 MiB `/tmp` tmpfs. GNU `timeout` sends TERM at 110 seconds and escalates to KILL after 5 seconds; the Docker client is bounded at 120 seconds with a 4 MiB output cap. Ordinary teardown uses `--rm` and best-effort forced removal. On host kill check for stranded `nightops-<uuid>` containers. Child output is never included in repair errors. Only after both checks does Git create the local commit. A successful local repair is **not** a Sonar pass, remote staging or PR.

## Interruption and evidence

An exclusive directory keyed by source realpath and repair branch reserves the attempt **before Docker or Git runs**. A replay after partial work, verification or an uncheckpointed commit refuses to start; it does not adopt an unverified clone, claim success or spend another model request. Preserve the directory and report for review; do not remove a reservation to make an unattended run continue. Successful higher-level checkpoints can reuse their recorded commit/path. Discard state and containers only after operator reconciliation; state contains a full local clone.

`node --test repair-local.test.ts` exercises real local Git and a simulated Docker command boundary. It does not establish that an operator's pinned images, model endpoint, actual Tirion invocation or target scripts work. Validate those with an approved disposable target on the provisioned host before using unattended mode.
