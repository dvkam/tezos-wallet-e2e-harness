# Maintainer runbook

Operational reference for setup, consumer lanes, workflows, exit codes, and known baseline findings. For release qualification, see [the Temple release matrix](release-matrix.md); for request-type coverage, see [Temple request types](request-types.md).

## Setup

Requirements: Ubuntu 24.04 (Linux or WSL), Node `24.22.1` (`engines: >=24.22.1 <25`), npm, Git, Python 3, `xvfb` / `xauth`, and Playwright Chromium. Sandbox checks (`temple:network`, `temple:transfer`) also require a running Linux Docker engine (`docker info`) and the pinned Tezbox image.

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
npm run wallet:acquire && npm run wallet:verify   # Temple 2.0.34 unpacked Chrome archive
npm run kukai:acquire && npm run kukai:verify     # Pinned Kukai artifact
npm run umami:acquire && npm run umami:verify     # Pinned Umami AppImage
```

For Tezbox sandbox runs, pull the pinned image once:

```sh
docker pull ghcr.io/tez-capital/tezbox:tezos-v25.2@sha256:02896feb500cd5383bb9985d6812db579aebf13bace2f78a5f97a8866efe3caf
```

Keep at least 4 GiB free on both the temporary-workspace and `reports/` filesystems (and on the backing Windows drive under WSL; override with `WALLET_WSL_HOST_DRIVE`). Never fund the public test account in `fixtures/account.json` or use personal wallet profiles.

## Consumer lanes and lane updates

| Lane | Beacon packages | Taquito and Beacon wallet | Purpose |
| --- | --- | --- | --- |
| `stable` | `4.8.5-ecad` | `25.1.1` | Default lane |
| `candidate` | `4.9.0-ecad-beta.0` | `25.2.0-beta1` | Candidate under test (includes Beacon #119 disconnect fix) |
| `historical` | `4.8.4-ecad` | `25.1.0` | Older baseline / disconnect reproducer |

The root `package-lock.json` is the development installation. Runners copy runnable sources plus `consumers/<lane>/package.json` and `package-lock.json` into an isolated temporary workspace, run `npm ci --ignore-scripts`, verify the installed graph, build, run tests, and delete the workspace and browser profiles on exit.

To update a lane:

1. Pin exact versions in `consumers/<lane>/package.json` and regenerate `consumers/<lane>/package-lock.json` with Node `24.22.1`.
2. Keep `scripts`, `devDependencies`, `engines`, and `overrides` synchronized with root `package.json` (enforced by `tests/harness-invariants.test.ts`).
3. Update `laneVersions` in `scripts/consumer-workspace.ts`.
4. Run `npm run consumer:check -- --lane <lane>`, then run the real-wallet commands sequentially for that lane. Never edit a prior report to describe a new dependency graph.

If you edit files covered by `formal/coverage.json` (`scripts/consumer-graph.ts`, `scripts/lifecycle-verdict.ts`, `formal/verify-publication.ts`) or `formal/adapter-coverage.json` (`scripts/kukai-verdict.ts`, `scripts/run-adapter.ts`, `e2e/kukai.spec.ts`, `formal/AdapterPublication.tla`, `scripts/adapter-publication.ts`, `scripts/adapter-cleanup.ts`), refresh the recorded SHA-256 hashes from `npm run verify:publication` or `npm run verify:adapters`.

## Workflows

All real-wallet commands default to `--lane stable`; pass `-- --lane candidate` or `-- --lane historical` to select another lane. Run real-wallet commands sequentially with zero retries.

| Command | Scope | Prerequisites |
| --- | --- | --- |
| `npm run consumer:check -- --lane <lane>` | Isolated install, graph attestation, build, `npm test`, `verify:publication`, `verify:adapters`, `verify:umami` | Node `24.22.1`, Python 3 |
| `npm run verify:runner` | Interruption and workspace/profile cleanup control | Node `24.22.1` |
| `xvfb-run -a npm run temple:lifecycle` | 3 fresh-profile Temple attempts (onboard, reject, pair, reload, sign, reject sign, disconnect) | Temple artifact, Chromium, Xvfb |
| `xvfb-run -a npm run temple:network` | Tezbox chain identity (`NetXtJqPyJGB6Pc`) proof with zero injections | Temple artifact, Chromium, Xvfb, Docker |
| `xvfb-run -a npm run temple:transfer` | Fresh Tezbox 0.1 tez transfer with independent receipt and recipient balance delta | Temple artifact, Chromium, Xvfb, Docker |
| `npm run shadownet:preflight` | Read-only Shadownet RPC chain and genesis check | Network access |
| `xvfb-run -a npm run temple:shadownet:network` | Read-only Shadownet network proof through local gateway (zero mutations) | Temple artifact, Chromium, Xvfb |
| `xvfb-run -a npm run temple:requests` | RAW sign, forged-genesis OPERATION sign, and rejected operation request | Temple artifact, Chromium, Xvfb |
| `xvfb-run -a npm run kukai:lifecycle` | Pinned Kukai P2P lifecycle | Kukai artifact, Chromium, Xvfb |
| `xvfb-run -a npm run umami:diagnostics` | Pinned Umami diagnostic suite | Umami artifact, Chromium, Xvfb |
| `npm run build && node --test tests/beacon-picker-images.browser.mjs` | On-demand Beacon picker image loading and Matrix P2P readiness smoke | Chromium |
| `npm run build && npm run wire:measure` | Browser-to-preview TCP wire-byte benchmark for `/`, `/sandbox.html`, `/shadownet.html` | Chromium |

Each runner prints its report directory under `reports/` containing `result.json`, `installed-graph.json`, `source-files.json`, copied lane manifests, `playwright.json`, raw `artifacts/*/measurement.json` or `sandbox.json` / `shadownet.json` / `requests.json`, and `artifacts/*/trace.zip` (inspect with `npx playwright show-trace <trace.zip>`). GitHub Actions (`.github/workflows/harness-checks.yml`) runs `consumer:check` and `verify:runner` on `stable` and `candidate`; green CI validates the harness, not wallet release readiness.

## Exit codes and statuses

- **Deterministic check (`consumer:check`)**: exits `0` on `harness-checks-passed`, `1` on any test, graph, build, formal check, interruption, or cleanup failure.
- **Real-wallet runners (`temple:*`, `kukai:lifecycle`, `umami:diagnostics`)** exit `0` only on `workflow-passed`. The pinned mainnet lifecycle runners can pass with [reviewed ambient findings](ambient-baseline.md). Any non-green status exits `1`:
  - `workflow-passed-with-dapp-errors`
  - `workflow-passed-with-wallet-findings`
  - `workflow-passed-with-unattributed-findings`
  - `workflow-passed-with-contract-findings`
  - `workflow-passed-without-ambient-baseline`
  - `failed` or `interrupted`
- **Release matrix CLI (`node scripts/release-matrix.ts`)**: exits `0` when all required rows pass, `1` when the matrix is `not-green`, and `2` on invalid arguments, declaration, or manifest.

Protocol/operation outcomes and health findings are always recorded separately: an applied transfer or verified signature remains recorded even when wallet health or contract findings force exit `1`.

## Earlier wallet observations

These observations came from Temple `2.0.34` on Ubuntu 24.04 with Node `24.22.1`. Only the exact entries in the ambient baseline can affect lifecycle acceptance:

- **Stable and historical lifecycle disconnect**: all three attempts reached signing and rejection recovery, then hung on disconnect.
- **Candidate lifecycle disconnect**: completed all three attempts including disconnect and account absence after reload, but remained non-green due to wallet health and signing-metadata findings.
- **Temple `signingType` omission**: Temple `2.0.34` omits `signingType` from sign responses even when independent exact-byte signature verification passes (`workflow-passed-with-contract-findings` when health is clean).
- **Temple background HTTP 400/429**: fresh wallet-only startup reproduces a referral HTTP 400 (race before session registration) and EVM/CoinGecko HTTP 429 rate-limit responses (`workflow-passed-with-wallet-findings`).
- **Temple RAW payload rewrap**: `temple:requests` observes that Temple `2.0.34` double-hex-encodes RAW payloads and prefixes `0501` + decimal length instead of signing the requested bytes directly (reproduced in `lib/temple-raw.ts`).
- **Tezbox network and transfer**: both `stable` and `candidate` proved chain identity (`temple:network`) and applied an independently verified 0.1 tez transfer (`temple:transfer`), while wallet HTTP findings prevented a clean exit `0`.
- **Remaining release gates**: genuine Chrome Web Store Temple + default picker (#13), bounded Shadownet live transfer (#10), second-host verification (#19), and Kukai/Umami qualification gates remain separate from deterministic CI.
