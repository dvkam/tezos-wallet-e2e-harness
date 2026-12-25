# Tezos wallet end-to-end tests

This repository tests Beacon and Taquito consumer web apps against real Tezos wallets across four pinned dependency lanes: `stable`, `candidate`, `remote`, and `historical`. It supports Temple, Kukai, and Maroni (plus legacy Umami diagnostics). Each test page exposes every user control programmatically on `window.dappApi` so automation and manual clicks share one code path.

Every runner copies the source tree and one lane lockfile into an isolated temporary directory, runs `npm ci --ignore-scripts`, checks the installed dependency graph, builds the test app, runs Playwright with zero retries and one worker, and deletes the temporary workspace and browser profiles on exit.

## Prerequisites

Install these tools on Ubuntu 24.04 on Linux or WSL:

- Node `24.22.1` matching the `>=24.22.1 <25` engine range, plus npm and Git
- Python 3
- `xvfb` and `xauth` for virtual display runs
- Playwright Chromium installed with `npx playwright install --with-deps chromium`

Some workflows require extra tools:

- Local Tezbox chain runs need Docker and the pinned Tezbox image `ghcr.io/tez-capital/tezbox:tezos-v25.2@sha256:02896feb500cd5383bb9985d6812db579aebf13bace2f78a5f97a8866efe3caf`.
- Building Kukai from source needs Node `22.23.4`.

## Quick start

Clone the repository, install dependencies, and run the deterministic checks before testing any wallet:

```sh
git clone https://github.com/dvkam/tezos-wallet-e2e-harness.git
cd tezos-wallet-e2e-harness
npm ci --ignore-scripts
npx playwright install --with-deps chromium
npm test
npm run build
npm run consumer:check -- --lane stable
npm run consumer:check -- --lane candidate
npm run sdk:acquire && npm run sdk:verify
npm run consumer:check -- --lane remote
```

`npm test` runs the unit tests and invariant checks. `consumer:check` verifies that each lane installs cleanly from its lockfile, passes typechecking and build, and satisfies the formal verdict checks. Passing `consumer:check` confirms the test suite works. It does not test any real wallet.

## How to run wallet workflows

All wallet commands default to the `stable` lane. Append `-- --lane candidate`, `-- --lane remote`, or `-- --lane historical` to select another lane. `stable` and `candidate` are the release-gating consumer lanes; `remote` is an experimental patch-testing lane checked in CI (`Deterministic checks / remote`) using SHA-512-pinned tarballs (`file:.remote-sdk/*.tgz`) of all 18 Taquito and 12 Beacon packages, of which the lane loads the 18 its pages need. `npm run sdk:acquire` builds them from two exact source commits, so the lane depends on GitHub and npm but on no preview storage (see [the maintainer runbook](docs/verification.md) for the pin-refresh steps). Run real-wallet commands one at a time because they share public Beacon relays and RPC endpoints.

### Temple

1. Download and verify the pinned Temple `2.0.34` Chrome archive:

   ```sh
   npm run wallet:acquire && npm run wallet:verify
   ```

2. Run the three-attempt mainnet lifecycle covering onboarding, permission rejection, pairing, reload, signing, signing rejection, and disconnect:

   ```sh
   xvfb-run -a npm run temple:lifecycle
   xvfb-run -a npm run temple:lifecycle -- --lane candidate
   ```

3. Run the no-funds request-type suite covering RAW sign, forged-genesis OPERATION sign, and rejected operation requests:

   ```sh
   xvfb-run -a npm run temple:requests -- --lane stable
   xvfb-run -a npm run temple:requests -- --lane candidate
   ```

4. Run the Beacon default-picker signing smoke with a genuine Chrome Web Store install by pointing `TEMPLE_STORE_CHROME` at a visible Chrome binary, or run it with the unpacked archive:

   ```sh
   DISPLAY=:0 TEMPLE_STORE_CHROME=/absolute/path/to/chrome npm run temple:picker -- --lane stable
   ```

   See [the Temple default-picker guide](docs/temple-picker.md) for the installation prompts and qualification rules.

5. For local Tezbox network and transfer runs, pull the pinned Docker image once and run each command:

   ```sh
   docker pull ghcr.io/tez-capital/tezbox:tezos-v25.2@sha256:02896feb500cd5383bb9985d6812db579aebf13bace2f78a5f97a8866efe3caf
   xvfb-run -a npm run temple:network -- --lane stable
   xvfb-run -a npm run temple:transfer -- --lane stable
   ```

6. For Shadownet read-only network proof, run the preflight check and then the network workflow:

   ```sh
   npm run shadownet:preflight
   xvfb-run -a npm run temple:shadownet:network -- --lane candidate
   ```

7. For bounded Shadownet transfers, run the local Tezbox control first:

   ```sh
   xvfb-run -a npm run temple:shadownet:control -- --lane stable
   ```

   See [the bounded transfer guide](docs/bounded-shadownet-transfer.md) before running `temple:shadownet:transfer` or `shadownet:reconcile` against Shadownet.

### Kukai

1. Build and verify the pinned Kukai commit from source:

   ```sh
   npm run kukai:acquire && npm run kukai:verify
   ```

   If you prepared Kukai with an older revision of this repository, rerun `npm run kukai:acquire` so the manifest sorts file paths in code-unit order.

2. Run the three-attempt pinned P2P lifecycle:

   ```sh
   xvfb-run -a npm run kukai:lifecycle -- --lane stable
   xvfb-run -a npm run kukai:lifecycle -- --lane candidate
   ```

3. Run the single-attempt compatibility check against hosted `https://wallet.kukai.app`:

   ```sh
   xvfb-run -a npm run kukai:hosted -- --lane stable
   xvfb-run -a npm run kukai:hosted -- --lane candidate
   ```

4. For local Tezbox transfer testing with the Kukai source variant, build the variant and run `kukai:tezbox`:

   ```sh
   node scripts/kukai-artifact.mjs --tezbox --prepare
   node scripts/kukai-artifact.mjs --tezbox
   xvfb-run -a npm run kukai:tezbox -- --lane stable
   ```

   The Tezbox variant does not qualify the pinned Kukai build. See [the Kukai guide](docs/kukai.md) for reproducibility notes, findings, and variant limits.

### Maroni (diagnostic Umami-adapter runs and legacy Umami)

1. Acquire and verify the pinned Maroni `0.1.0` Linux amd64 package from [Maroni's test-build prerelease](https://github.com/dvkam/maroni/releases/tag/test-build-095405b) (or point `MARONI_DEB` at a local copy of the pinned `.deb`):

   ```sh
   npm run maroni:acquire && npm run maroni:verify
   ```

   [The Maroni pin](fixtures/maroni-fork.json) records the source commit (`095405bcf773cbb3415eb6db9ce7f049f1a1a948`), archive SHA-256, download URL, executable, and Octez relay hosts.

2. Run the diagnostic Maroni lifecycle (pass `--repeats N` to run repeated simulations, and `--lane remote` to test unreleased dApp-side Taquito and Beacon SDK patches):

   ```sh
   xvfb-run -a npm run maroni:lifecycle -- --lane remote
   xvfb-run -a npm run maroni:lifecycle -- --lane remote --repeats 10
   xvfb-run -a npm run maroni:lifecycle -- --lane candidate
   ```

   **Scope notes:**
   - **Diagnostic identity:** `maroni:lifecycle` and `maroni:tezbox` reuse the Umami adapter path (`result.json` records `wallet: "umami"` and `qualifiesPublished: false`) and cannot qualify an official Trilitech Umami release or act as a first-class Maroni release gate yet.
   - **dApp-side vs wallet-side SDK scope:** `--lane remote` tests unreleased dApp-side Taquito (`d2cba65d6618bda6990e5e35ab986470840b53e5`) and Beacon (`ffe3153e7b6464373e8676000582ea74a3f5a86d`) patches against the pinned Maroni `095405b` desktop wallet, whose embedded wallet dependencies are published `@ecadlabs/beacon-wallet@4.9.0-ecad` and `@taquito/*@25.2.0`. `fixtures/remote-sdk.json` also pins the unreleased `beacon-wallet`, but this Maroni build does not contain it.
   - **UI automation:** The pinned Maroni `095405b` build exposes `window.maroniApi` (installed via `installMaroniUi(window)` in `apps/desktop/src/index.tsx`), while dApp pages remain strictly driven via `window.dappApi`. In this diagnostic PR, `maroni:lifecycle` reuses the existing Umami Playwright adapter (`e2e/adapters/umami-adapter.ts`, which drives Electron dialogs via role/text locators for mnemonic import, password entry, permission approval, and payload signing/rejection) so Maroni and legacy Umami share one adapter path; migrating Maroni wallet steps onto `window.maroniApi` is tracked as a follow-up alongside first-class Maroni identity.
   - **Relay evidence:** Maroni evidence records observed relay hosts. A passing workflow must contact a declared Octez relay and must not contact `papers.tech`. Legacy `umami:acquire`, `umami:verify`, `umami:diagnostics`, and `umami:fork` commands remain available.

3. For Tezbox, pull the pinned image in the [Temple instructions](#temple). Install OpenSSL 3, `libnss3-tools`, and `authbind`. If port 443 needs elevation and no `authbind` rule exists for it, grant your test account permission once. Run the test as your account, not as root.

   ```sh
   test ! -e /etc/authbind/byport/443 && sudo install -o "$(id -un)" -m 500 /dev/null /etc/authbind/byport/443
   authbind --deep xvfb-run -a npm run maroni:tezbox -- --lane remote
   authbind --deep xvfb-run -a npm run umami:tezbox -- --lane stable
   ```

   The runner adds `https://tezbox.test/umami` through Umami's Add Network form. Electron resolves the hostname to the proxy on `127.0.0.1:443`. Run one Umami Tezbox test at a time. The runner creates a CA and trusts it only in the test profile. The form has no explicit port. The runner leaves certificate checks on and does not patch Umami. The proxy serves the wallet's background TzKT reads for this test only. It reads the funded account balance and head level from Tezbox and returns empty lists for unused views. The transfer uses Tezbox RPC, not the indexer fixture. Check `result.json` for the transfer verdict and the raw measurement for wallet health.

## Reports and verdicts

Each runner prints its report directory under `reports/`. That directory contains `result.json`, `run.log`, `installed-graph.json`, `source-files.json`, copied lane manifests, `playwright.json`, raw measurement files, and Playwright traces. `result.json` carries the run ID, start and end times, stage timings and the lifecycle verdict with the reasons that block a clean pass. `run.log` keeps the output of the run. See [the report fields](docs/verification.md). Open a trace with `npx playwright show-trace <path-to-trace.zip>`.

Real-wallet runners exit `0` only on `workflow-passed`. Protocol outcomes and health findings are recorded separately, so an applied transfer or verified signature stays in the report even when wallet, dApp, or contract findings force exit `1`. Pinned Temple, Kukai, and Umami lifecycle runs require a reviewed entry in `fixtures/ambient-baseline.json` for the tested artifact digest. See [the ambient baseline policy](docs/ambient-baseline.md) for the exact service failures that can pass without blocking a run.

## Temporary disk space

Budget at least 4 GiB of free space per consumer or wallet run. One Umami stable run used about 3 GB on a WSL host. Runners check for at least 4 GiB free on both the temporary workspace filesystem and the `reports/` filesystem before installing dependencies. Kukai preparation checks its artifact and temporary filesystems as well. Docker images and downloaded wallet artifacts need extra space.

On WSL, runners also require 4 GiB free on the Windows drive storing the distribution. The default is drive `C`, even when `/mnt/c` is not mounted. If your distribution lives on another drive, set `WALLET_WSL_HOST_DRIVE` to that drive letter, such as `D`. Deleting Linux files after a run does not shrink a WSL virtual disk.

Runners remove their temporary workspace, scratch files, and browser or wallet profiles on exit. Reports and the npm cache stay on disk.

## Safety rules

- Never fund the public test account in `fixtures/account.json` on any public chain, and never use personal wallet profiles or keys.
- Never weaken verdicts, formal properties, or health checks, and never filter out wallet or dApp failures to obtain a green result.
- Run real-wallet commands sequentially against shared public services, and keep failed reports instead of editing them for a new dependency graph.

## Measuring dApp wire bytes

After installing Playwright Chromium, build the app and run the wire-byte benchmark:

```sh
npm run build
npm run wire:measure
node --test tests/beacon-picker-images.browser.mjs
```

`wire:measure` opens `/`, `/sandbox.html`, and `/shadownet.html` in fresh Chromium instances with normal compression negotiation against the preview server. It reports browser-to-preview TCP payload totals in both directions and CDP request details. Those totals exclude TCP and IP headers, browser background traffic, wallet flows, and RPC calls.

The wire check measures a lane's own build and compares it with the budget recorded for that lane in `fixtures/wire-budget.json`:

```sh
node scripts/run-temple.ts wire --lane candidate
```

It installs the lane, builds it, measures the three routes and writes `wire.json` to the report directory. Each route shows the recorded bytes, the measured bytes, the difference, the budget and the headroom, and for lanes other than `stable` the distance from the recorded `stable` lane. The run exits `0` only if every route is within its budget. A lane or route without a recorded budget fails. See [the wire budget](docs/verification.md#wire-budget) for how to record one. `tests/beacon-picker-images.browser.mjs` verifies that cold page loads fetch no picker images and that the default Beacon picker loads and displays them when opened.

## Documentation

- [Maintainer runbook](docs/verification.md) covers setup, consumer lanes, all workflows, exit codes, and earlier wallet observations.
- [Ambient baseline policy](docs/ambient-baseline.md) explains finding classes and how to review baseline changes in `fixtures/ambient-baseline.json`.
- [Temple release matrix](docs/release-matrix.md) explains how to declare and evaluate local release evidence.
- [Temple default picker](docs/temple-picker.md) covers Chrome Web Store and unpacked picker runs.
- [Temple request types](docs/request-types.md) covers RAW sign, forged-genesis OPERATION sign, and rejected operation checks.
- [Bounded Shadownet transfer](docs/bounded-shadownet-transfer.md) covers local controls, live transfer opt-in, and read-only reconciliation.
- [Kukai notes](docs/kukai.md) covers source build reproducibility, pinned lifecycle findings, hosted checks, and the local Tezbox variant.
