# Maintainer runbook

This runbook covers host setup, consumer lanes, every npm workflow, exit codes, and earlier wallet observations. For release qualification, see [the Temple release matrix](release-matrix.md). For ambient wallet failure rules, see [the ambient baseline policy](ambient-baseline.md).

## Host setup

Install these tools on Ubuntu 24.04 on Linux or WSL:

- Node `24.22.1` matching `engines: >=24.22.1 <25`, plus npm and Git
- Python 3
- `xvfb` and `xauth`
- Playwright Chromium
- Docker with a running Linux daemon checked with `docker info` for Tezbox runs
- Node `22.23.4` for building Kukai from source

Clone the repository and run the baseline checks:

```sh
git clone https://github.com/dvkam/tezos-wallet-e2e-harness.git
cd tezos-wallet-e2e-harness
npm ci --ignore-scripts
npx playwright install --with-deps chromium
npm test
npm run build
```

Acquire and verify wallet artifacts before running real-wallet commands:

```sh
npm run wallet:acquire && npm run wallet:verify
npm run kukai:acquire && npm run kukai:verify
npm run maroni:acquire && npm run maroni:verify
npm run amami:acquire && npm run amami:verify
npm run sdk:acquire && npm run sdk:verify
```

Those commands prepare four pinned wallets and the SDK packages for the `remote` lane:

- Temple `2.0.34` unpacked Chrome extension archive under `.artifacts/temple/`
- Kukai source build from commit `1b79adc438dd4b54f1526c489fcd154e1302f802` under `.artifacts/kukai/`
- Maroni `0.1.0` Debian package built from commit `095405bcf773cbb3415eb6db9ce7f049f1a1a948`, from its [test-build prerelease](https://github.com/dvkam/maroni/releases/tag/test-build-095405b), unpacked under `.artifacts/maroni/<archive SHA-256>/unpacked/`
- Amami `0.20.0` Debian package from its [v0.20.0 release](https://github.com/melon-dog/amami/releases/tag/v0.20.0), unpacked under `.artifacts/amami/<archive SHA-256>/unpacked/`
- 18 Taquito and 12 Beacon packages built from source under `.artifacts/remote-sdk/`, which takes several minutes

For Tezbox sandbox runs, pull the pinned image once:

```sh
docker pull ghcr.io/tez-capital/tezbox:tezos-v25.2@sha256:02896feb500cd5383bb9985d6812db579aebf13bace2f78a5f97a8866efe3caf
```

Keep at least 4 GiB free on the temporary workspace filesystem and the `reports/` filesystem. On WSL, also keep 4 GiB free on the backing Windows drive and override the drive letter with `WALLET_WSL_HOST_DRIVE` if the distribution is not on `C`. Never fund the public test account in `fixtures/account.json` or use personal wallet profiles.

## Consumer lanes and updates

| Lane | Beacon packages | Taquito and Beacon wallet | Purpose |
| --- | --- | --- | --- |
| `stable` | `4.8.5-ecad` | `25.1.1` | Default lane |
| `candidate` | `4.9.0-ecad` | `25.2.0` | Latest published npm release lane |
| `remote` | `4.9.0-ecad` (built from `ecadlabs/beacon-sdk-taquito-patches@ffe3153e7b6464373e8676000582ea74a3f5a86d`) | `25.2.0` (built from `ecadlabs/taquito@d2cba65d6618bda6990e5e35ab986470840b53e5`) | Unreleased dApp-side patch lane. `sdk:acquire` builds all 18 Taquito and 12 Beacon packages from those commits and repacks them deterministically; every tarball is SHA-512-pinned in `fixtures/remote-sdk.json`. The lane installs the 10 Taquito and 8 Beacon packages its pages need via `file:.remote-sdk/*.tgz`; it does not load the other 12, so it cannot find regressions in them. Its pages bundle the SDK as built. The other lanes rewrite it so their pages load faster: they defer unused Beacon transports (`scripts/lazy-beacon-transports.ts`) and move Beacon UI's inline images into files (`scripts/externalize-inline-images.ts`). |
| `historical` | `4.8.4-ecad` | `25.1.0` | Older baseline and disconnect reproducer |

The root `package-lock.json` is the development installation. Runners copy runnable sources plus `consumers/<lane>/package.json` and `consumers/<lane>/package-lock.json` into an isolated temporary workspace, run `npm ci --ignore-scripts`, verify the installed dependency graph, build, run tests, and delete the workspace and browser profiles on exit.

To update a lane:

1. Pin exact versions in `consumers/<lane>/package.json` and regenerate `consumers/<lane>/package-lock.json` with Node `24.22.1`.
2. Keep `scripts`, `devDependencies`, `engines`, and `overrides` synchronized with root `package.json`. `tests/harness-invariants.test.ts` enforces this parity.
3. Update `laneVersions` in `scripts/consumer-workspace.ts`.
4. Run `npm run consumer:check -- --lane <lane>`, then run the real-wallet commands sequentially for that lane. Never edit an earlier report to describe a new dependency graph.

To refresh the experimental `remote` lane pins:

1. Update the full 40-character `commit` and the `version` of `taquito` or `beacon` in `fixtures/remote-sdk.json`. `ref` names the branch the commit was taken from. Add new packages to `packages`; list published packages in the `@taquito` scope that the monorepo does not build in `registryPackages`. The build stops if these lists do not match the source tree.
2. Run `npm run sdk:acquire -- --allow-unpinned`. It checks out both commits in temporary folders, builds and deterministically repacks every package, removes the folders, and prints both replacement `tarballs` maps. The old `tarballs` entries are ignored in this mode.
3. Replace `taquito.tarballs` and `beacon.tarballs` in `fixtures/remote-sdk.json` with the printed maps. Update the tarball filenames and package list in `consumers/remote/package.json`, `laneVersions.remote` in `scripts/consumer-workspace.ts`, and the commits named in this file and in `README.md`.
4. In a temporary copy of `consumers/remote` with the new tarballs in `.remote-sdk`, delete every `node_modules/@taquito/*` and `node_modules/@ecadlabs/beacon-*` entry from `package-lock.json`, then run `npm install --package-lock-only --ignore-scripts --no-audit --no-fund` with Node `24.22.1` and copy the lockfile back. Without the deletion npm keeps the old hashes, because the filenames do not change.
5. Run `npm run sdk:verify && npm test && npm run consumer:check -- --lane remote`, then run `xvfb-run -a npm run maroni:lifecycle -- --lane remote`.

If you edit files covered by `formal/coverage.json`, namely `scripts/consumer-graph.ts`, `scripts/remote-sdk.ts`, `scripts/lifecycle-verdict.ts`, or `formal/verify-publication.ts`, or files covered by `formal/adapter-coverage.json`, namely `scripts/kukai-verdict.ts`, `scripts/run-adapter.ts`, `e2e/kukai.spec.ts`, `formal/AdapterPublication.tla`, `scripts/adapter-publication.ts`, or `scripts/adapter-cleanup.ts`, refresh the recorded SHA-256 hashes using output from `npm run verify:publication` or `npm run verify:adapters`.

## Workflows

All real-wallet commands default to `--lane stable`. Pass `-- --lane candidate`, `-- --lane remote`, or `-- --lane historical` to select another lane. Run real-wallet commands sequentially with zero retries. `maroni:lifecycle` and `maroni:tezbox` record `wallet: "maroni"` and run the pinned Maroni `095405b` package. `amami:lifecycle` and `amami:tezbox` record `wallet: "amami"` and run the pinned Amami `0.20.0` release package.

| Command | Scope | Prerequisites |
| --- | --- | --- |
| `npm run consumer:check -- --lane <lane>` | Isolated install, graph attestation, build, `npm test`, `verify:publication`, `verify:adapters`, `verify:desktop` | Node `24.22.1`, Python 3 |
| `npm run sdk:acquire && npm run sdk:verify` | Build the `remote` lane's SDK packages from the pinned commits and check every hash. The build ignores your git config and `GIT_*` variables, including any proxy or certificate set there | Git, npm, Python 3 |
| `npm run verify:runner` | Temple runner interruption and cleanup control | Node `24.22.1` |
| `npm run verify:adapter-runner` | Adapter runner interruption and cleanup control | Node `24.22.1` |
| `npm run verify:desktop-cleanup -- <maroni\|amami>` | Process and profile cleanup control against the real pinned desktop wallet | Node `24.22.1`, wallet artifact, Xvfb |
| `xvfb-run -a npm run temple:lifecycle` | Three fresh-profile Temple attempts covering onboard, reject, pair, reload, sign, reject sign, and disconnect | Temple artifact, Chromium, Xvfb |
| `DISPLAY=:0 TEMPLE_STORE_CHROME=<path> npm run temple:picker` | Default Beacon picker signing smoke with Chrome Web Store Temple, or unpacked archive when `TEMPLE_STORE_CHROME` is unset | Chrome or Temple artifact, display |
| `xvfb-run -a npm run temple:requests` | RAW sign, forged-genesis OPERATION sign, and rejected operation request | Temple artifact, Chromium, Xvfb |
| `xvfb-run -a npm run temple:network` | Tezbox chain identity `NetXtJqPyJGB6Pc` proof with zero injections | Temple artifact, Chromium, Xvfb, Docker |
| `xvfb-run -a npm run temple:transfer` | Fresh Tezbox 0.1 tez transfer with independent receipt and recipient balance delta | Temple artifact, Chromium, Xvfb, Docker |
| `npm run shadownet:preflight` | Read-only Shadownet RPC chain and genesis check | Network access |
| `xvfb-run -a npm run temple:shadownet:network` | Read-only Shadownet network proof through local gateway with zero mutations | Temple artifact, Chromium, Xvfb |
| `xvfb-run -a npm run temple:shadownet:control` | Local Tezbox bounded-transfer control before live Shadownet runs | Temple artifact, Chromium, Xvfb, Docker |
| `SHADOWNET_LIVE_TRANSFER=YES xvfb-run -a npm run temple:shadownet:transfer` | Live bounded Shadownet transfer with pre-send journal and dedicated funded credentials | Temple artifact, Chromium, Xvfb, private credentials |
| `npm run shadownet:reconcile -- <source address>` | Read-only reconciliation of a pending Shadownet transfer journal | Network access |
| `xvfb-run -a npm run kukai:lifecycle` | Three fresh-profile pinned Kukai P2P lifecycle attempts | Kukai artifact, Chromium, Xvfb |
| `xvfb-run -a npm run kukai:hosted` | Single-attempt compatibility check against `https://wallet.kukai.app` | Chromium, Xvfb |
| `xvfb-run -a npm run kukai:tezbox` | Local Tezbox transfer check using the Kukai source variant | Kukai Tezbox variant, Chromium, Xvfb, Docker |
| `npm run maroni:acquire && npm run maroni:verify` | Download and check the pinned Maroni package | Network access, or `MARONI_DEB` |
| `npm run amami:acquire && npm run amami:verify` | Download and check the pinned Amami package | Network access, or `AMAMI_DEB` |
| `xvfb-run -a npm run maroni:lifecycle` | Three fresh-profile pinned Maroni lifecycle attempts | Maroni artifact, Chromium, Xvfb |
| `xvfb-run -a npm run amami:lifecycle` | Three fresh-profile pinned Amami lifecycle attempts | Amami artifact, Chromium, Xvfb |
| `xvfb-run -a npm run maroni:tezbox` | Local Tezbox transfer with Maroni, through an HTTPS proxy on a free loopback port | Maroni artifact, Chromium, Xvfb, Docker, OpenSSL 3, `certutil` |
| `xvfb-run -a npm run amami:tezbox` | Local Tezbox transfer with Amami, through the same proxy | Amami artifact, Chromium, Xvfb, Docker, OpenSSL 3, `certutil` |
| `npm run build && node --test tests/beacon-picker-images.browser.mjs` | On-demand Beacon picker image loading and Matrix P2P readiness check. It does not apply to a `remote` build, which keeps the images inline | Chromium |
| `node scripts/verify-interruption.mjs browser temple lifecycle --lane candidate` | Interrupt a real run while its browser is open and prove that no owned process, profile, workspace or run lock is left. `tezbox temple network` covers the container, `electron adapter maroni` the desktop wallet | Wallet artifact, Chromium, Xvfb, Docker for `tezbox` |
| `node --test tests/confirm-click.browser.ts` | Confirmation click when the wallet window closes during the click, with controls for a window that closes too early or stays open | Chromium |
| `node scripts/evidence-bundle.ts create <report> [--out <directory>]`, then `verify <sha256>.tar` | Secret scan, then a content-addressed local archive of one run with a manifest of hashes. No upload | A saved report directory |
| `node scripts/soak-report.ts <lifecycle report>... [--out soak.json]` | Diagnostic soak report over lifecycle runs of any attempt count. Never qualifies a row | Saved lifecycle reports |
| `npm run build && npm run wire:measure` | Browser-to-preview TCP wire-byte benchmark for `/`, `/sandbox.html`, and `/shadownet.html` | Chromium |
| `node scripts/run-temple.ts wire --lane <lane>` | Build the lane and check its first-load wire bytes against the recorded budget, with before and after per route | Chromium |

Each runner prints its report directory under `reports/`. That directory holds `result.json`, `run.log`, `installed-graph.json`, `source-files.json`, copied lane manifests, `remote-sdk.json` with the tested commits and hashes on the `remote` lane, `playwright.json`, `artifacts/*/trace.zip`, and raw measurement files such as `measurement.json`, `sandbox.json`, `shadownet.json`, `requests.json`, `picker.json`, or `bounded-transfer.json`. Inspect a trace with `npx playwright show-trace <trace.zip>`.

`result.json` identifies and times the run:

- `schemaVersion` is `1`. Reports written before this field carry no version.
- `runId` is a fresh UUID. Temple lifecycle measurements repeat it.
- `startedAt`, `endedAt` and `durationMs` cover the whole run, cleanup included.
- `stages` lists each command the runner started, with its start time, duration, outcome, exit code or signal and the one minute load average at its start.
- `host` records the CPU count and the one, five and fifteen minute load averages at the start and end of the run. Compare durations between runs only with the load in view.
- `log` names the log file inside the report directory.

`run.log` keeps what the run printed. Runner lines carry a UTC time. Child output is saved as written and still appears live. Treat the log as private evidence and scan it for secrets before sharing.

Lifecycle measurements record `startedAt`, `durationMs` and `loadAverage` for every step in `stepResults`, whether the step passed or failed. `loadAverage` is the one minute load average of the host when the step began.

A lifecycle verdict names what blocks a clean pass. `blocking` lists each class with its count and attempts. `reasons` says the same in words, for example `Unbaselined ambient service findings: 44 in attempts 0, 1, 2, 3, 4`. The classes are `dapp`, `wallet-protocol`, `wallet-request-handling`, `ambient-service-unbaselined`, `unattributed`, `contract`, `rpc` and `ambient-baseline-missing`. The status still names only the first class. A clean pass has empty `blocking` and `reasons`. The hosted Kukai diagnostic has no `blocking` and names its result only in the status. The runner prints the reasons before its final status line. Temple network, transfer, Shadownet network and bounded transfer verdicts carry the same `blocking` and `reasons` and follow [the same baseline rules](ambient-baseline.md#network-and-transfer-runs).

`summary` in `result.json` groups what the run recorded without changing the raw attempts or findings. Failed attempts group by first failing step, error and the element it was about. A failure outside a step is named by its stage. A failed cleanup or evidence scan always makes a group of its own. Findings group by class, endpoint and status, and `kinds` counts the request record and the console error that Chromium adds for it. Every group has a `fingerprint` such as `fp1-f7088f1f6828b8a4`. The fingerprint leaves out attempt numbers, counts, colours, ports, identifiers, addresses and other numbers that change between runs, so the same failure keeps it across attempts and runs. A finding keeps its fingerprint when a baseline review changes its class. The runner prints one line per group. Summarize a saved report again with `node scripts/failure-summary.ts reports/<run>`, or add `--json`.

GitHub Actions in `.github/workflows/harness-checks.yml` runs `consumer:check` and `verify:runner` on `stable` and `candidate`. A third job builds both SDKs from source with `sdk:acquire`, compares them with the pins, and runs `consumer:check` on `remote`. Green CI validates the test suite and formal checks, not wallet release readiness.

## One real-wallet run at a time

Every run with a real wallet takes a machine-wide run lock. Only `check` and `wire` do not: they start no wallet. Tezbox runs take it too, because only their chain is local: Temple still calls its own services and public RPC endpoints, and Kukai, Maroni and Amami pair over the public Beacon relays.

A second run does not wait. It fails at once with status `failed` and names the holder:

```
RunLockHeld: Another real-wallet run holds the run lock: temple lifecycle --lane candidate, run 3f6c…, pid 4242 (node scripts/run-temple.ts lifecycle --lane candidate, up 4 min), started 2026-12-25T08:00:00.000Z, report /…/reports/temple-lifecycle-AbCdEf. Wait for it to finish or stop it. Lock file: /tmp/tezos-wallet-e2e-harness-1000/real-wallet.lock
```

The lock file holds the run ID, target, lane, start time, report directory, PID and the kernel start time of the holder. A run that finds the lock of a dead process, or of a PID that now belongs to another process, takes it over and notes that in `run.log`. It does not take over while processes of the dead run are still alive. Every process the runner starts carries `WALLET_RUN_ID`, so a preview server that outlived its runner is found by that ID. A browser or a desktop wallet hides its environment and is found by its profile directory in the report. The new run then fails with `RunLockOrphaned` and names each survivor with its PID, command and age. `node scripts/run-mutex.ts` prints the holder and any such processes at any time. An unreadable lock is never taken over. Remove it by hand only if no wallet run is active. Each user of the machine has one lock. Set `WALLET_RUN_LOCK` to use another file, for example to share one between users.

A run that ends while one of its processes is still running lists it in `survivingProcesses` in `result.json`, prints it and fails.

Ports: the runner serves the built app on a free port. A Playwright run started without the runner now does the same. The Tezbox proxy and the published Tezbox RPC port are free ports too. One fixed port remains. The Kukai Tezbox variant has `http://127.0.0.1:18732` compiled into the wallet build, so that port is part of the variant's identity. The Maroni and Amami HTTPS proxy takes a free port too: the wallet is given a URL with no port and Chromium's resolver rule sends the host name to the proxy's port.

## Wire budget

`fixtures/wire-budget.json` records, per lane and route, the first-load wire bytes measured when the budget was set (`recordedBytes`) and the most a later build may use (`budgetBytes`). `node scripts/run-temple.ts wire --lane <lane>` measures the lane's own build and compares. The report holds `wire` with one entry per route: recorded, measured, difference, budget, headroom and status. A route over its budget, a route more than 10 percent below its recorded bytes, a measured route without a budget, a budgeted route that was not measured and a lane without a budget all fail the run. The status is `harness-checks-passed` or `failed`. No wallet and no public service is involved, so the run takes no run lock.

Two builds of the same lane on one machine differed by at most one byte, so the recorded budgets add 1 percent, rounded up to a kibibyte. Lanes other than `stable` also print their distance from the recorded `stable` lane. That line is information. Each lane is judged against its own budget.

To record or change a budget, run the wire check, then print a lane entry from its `wire.json` and put it into the fixture in a reviewed PR:

```bash
WIRE_HARNESS_COMMIT=$(git rev-parse HEAD) node scripts/wire-budget.ts record candidate reports/temple-wire-EXAMPLE/wire.json 1
node scripts/wire-budget.ts check candidate reports/temple-wire-EXAMPLE/wire.json
```

`record` adds 1 percent when no headroom is given. Both commands refuse a `wire.json` from another lane. A budget below its own recording is rejected. The `remote` lane has no budget yet.

## Exit codes and statuses

An artifact check that is stopped at its time limit fails with `ChildTimeLimit`. The message names the command, the limit and the host load. It says nothing about the artifact.

- Deterministic check `consumer:check` exits `0` on `harness-checks-passed` and `1` on any test, graph, build, formal check, interruption, or cleanup failure.
- Real-wallet runners exit `0` only on `workflow-passed`. The pinned Temple, Kukai, Maroni, and Amami lifecycle runners can pass with [reviewed ambient findings](ambient-baseline.md). Any non-green status exits `1`:
  - `workflow-passed-with-dapp-errors`
  - `workflow-passed-with-wallet-findings`
  - `workflow-passed-with-unattributed-findings`
  - `workflow-passed-with-contract-findings`
  - `workflow-passed-with-health-findings`
  - `workflow-passed-without-ambient-baseline`
  - `failed` or `interrupted`
- The release matrix CLI `node scripts/release-matrix.ts` exits `0` when all required rows pass, `1` when the matrix is `not-green`, and `2` on invalid arguments, declaration, or manifest.

Protocol and operation outcomes stay separate from health findings. An applied transfer or verified signature remains recorded in `result.json` even when wallet health or contract findings force exit `1`.

## Earlier wallet observations

These observations came from Temple `2.0.34` on Ubuntu 24.04 with Node `24.22.1`. Only exact matches in `fixtures/ambient-baseline.json` can pass without failing a lifecycle run. The `candidate` observations below were recorded with Beacon `4.9.0-ecad-beta.0` and Taquito `25.2.0-beta1`, before that lane moved to `4.9.0-ecad` and `25.2.0`.

- Stable and historical lifecycle disconnect. All three attempts reached signing and rejection recovery, then hung on disconnect.
- Candidate lifecycle disconnect. All three attempts completed disconnect and account absence after reload, while wallet health and signing-metadata findings kept the exit nonzero.
- Temple `signingType` omission. Temple `2.0.34` omits `signingType` from sign responses even when independent exact-byte signature verification passes, giving `workflow-passed-with-contract-findings` when health is clean.
- Temple background HTTP 400 and 429. Fresh wallet startup reproduces a referral HTTP 400 and IPFS gateway HTTP 429 responses. The reviewed entries in `fixtures/ambient-baseline.json` cover those three exact endpoints for Temple `2.0.34`.
- Temple RAW payload rewrap. `temple:requests` observes that Temple `2.0.34` double-hex-encodes RAW payloads and prefixes `0501` plus the decimal length instead of signing the requested bytes directly. `lib/temple-raw.ts` reproduces that encoding.
- Tezbox network and transfer. Both `stable` and `candidate` proved chain identity in `temple:network` and applied an independently verified 0.1 tez transfer in `temple:transfer`, while wallet HTTP findings prevented exit `0`.
- Remaining release gates. Standalone runners exist for `temple:picker`, `temple:shadownet:transfer`, `kukai:lifecycle`, `kukai:tezbox`, `maroni:lifecycle`, and `maroni:tezbox`. Release matrix evaluation for Chrome Web Store picker runs, live Shadownet transfers, second-host verification (#19), and Kukai, Maroni and Amami qualification gates remain separate from deterministic CI.
