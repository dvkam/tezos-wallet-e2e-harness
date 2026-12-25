# Tezos wallet end-to-end tests

This repository tests Beacon and Taquito consumer web apps against real Tezos wallets across four pinned dependency lanes: `stable`, `candidate`, `remote`, and `historical`. It supports Temple, Kukai, Maroni, and Amami. Each test page exposes every user control programmatically on `window.dappApi` so automation and manual clicks share one code path.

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
- Maroni and Amami run only on Linux x64. Their checks need `dpkg-deb`. Their Tezbox runs also need OpenSSL 3 and `certutil` from `libnss3-tools`.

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

### Maroni and Amami

Maroni (`dvkam/maroni`) and Amami (`melon-dog/amami`) are desktop wallets. One adapter drives both. Each wallet has its own pin, UI profile, runner targets, evidence name and release rows. Their reports record `wallet: "maroni"` or `wallet: "amami"`.

| | Maroni | Amami |
| --- | --- | --- |
| Pin | [`fixtures/maroni.json`](fixtures/maroni.json) | [`fixtures/amami.json`](fixtures/amami.json) |
| Version and source | `0.1.0`, commit `095405bcf773cbb3415eb6db9ce7f049f1a1a948` | `0.20.0`, tag `v0.20.0` |
| Package | `maroni_0.1.0_amd64.deb` from the [test-build prerelease](https://github.com/dvkam/maroni/releases/tag/test-build-095405b) | `amami_0.20.0_amd64.deb` from the [v0.20.0 release](https://github.com/melon-dog/amami/releases/tag/v0.20.0) |
| Pairing link | `maroni://` | `amami://` |
| Local archive override | `MARONI_DEB` | `AMAMI_DEB` |

1. Acquire and verify the pinned package. The check compares the archive SHA-256, the Debian package name, version and architecture, and every extracted file with the pin:

   ```sh
   npm run maroni:acquire && npm run maroni:verify
   npm run amami:acquire && npm run amami:verify
   ```

   Both commands download the release asset the pin names in `url` and keep it only when its SHA-256 equals the pin. Set `MARONI_DEB` or `AMAMI_DEB` to use a local copy of the pinned archive instead. A rebuild of the same commit has different bytes and does not match the pin.

   The check also reads the Taquito and Beacon releases built into the packaged app and compares them with the pin: Taquito `25.2.0` in both, `@ecadlabs/beacon-wallet` `4.9.0-ecad` in Maroni and `@tezos-x/octez.connect-wallet` `5.0.6` in Amami.

2. Run the three-attempt lifecycle. Pass `--repeats N` for another attempt count:

   ```sh
   xvfb-run -a npm run maroni:lifecycle -- --lane candidate
   xvfb-run -a npm run maroni:lifecycle -- --lane remote
   xvfb-run -a npm run amami:lifecycle -- --lane candidate
   ```

   Each attempt imports the public test account, rejects and grants permission, signs, disconnects, rejects a signing request and recovers. A passing attempt must reach one of the relay hosts in the pin and must not contact `papers.tech`.

   The consumer lane selects the dApp-side Taquito and Beacon packages only. The wallet side is what the pinned package embeds, as verified above.

   The adapter drives the wallet through role, label and test ID locators over CDP. dApp pages are driven through `window.dappApi`. Maroni's own `window.maroniApi` is not used. [The desktop wallet notes](docs/desktop-wallets.md#why-the-maroni-profile-uses-locators-and-not-windowmaroniapi) record why.

   Each pin declares what its wallet does when a request dialog is closed. The run checks the real wallet against that declaration. See [the desktop wallet notes](docs/desktop-wallets.md) for both wallets' screens, pairing, rejection behaviour and findings.

   Amami 0.20.0 does not pass this lifecycle reliably. Its SDK can send the disconnect before the rejection response, which leaves the dApp's signing request pending.

3. For Tezbox, pull the pinned image in the [Temple instructions](#temple) and install OpenSSL 3 and `libnss3-tools`. No privileged port, `authbind` or root is needed.

   ```sh
   xvfb-run -a npm run maroni:tezbox -- --lane candidate
   xvfb-run -a npm run amami:tezbox -- --lane candidate
   ```

   The runner adds `https://tezbox.test/<wallet>` through the wallet's Add Network form. The URL has no port. The runner starts an HTTPS proxy on a free loopback port and starts the wallet with Chromium's `--host-resolver-rules=MAP tezbox.test 127.0.0.1:<port>`, so the wallet's requests for that name reach the proxy. The runner creates a CA and trusts it only in the test profile. It leaves certificate checks on and does not patch the wallet. The proxy serves the wallet's background TzKT reads for this test only. It reads the funded account balance and head level from Tezbox and returns empty lists for unused views. The transfer uses Tezbox RPC, not the indexer fixture. Check `result.json` for the transfer verdict and the raw measurement for wallet health.

## How to test Taquito without a wallet

`sdk:chain` runs Taquito operations and pure functions against Tezbox for one lane, with the same isolated workspace, lockfile and installed-graph check as the wallet runners. It reads every receipt from the node, not from Taquito.

```sh
npm run sdk:chain -- --lane stable
npm run sdk:chain -- --lane candidate
npm run sdk:chain -- --lane remote
npm run sdk:chain:diff -- --stable <report> --candidate <report> --remote <report>
```

`sdk:chain:diff` compares the three reports case by case and exits nonzero on a regression or a case that did not run. See [the SDK chain suite](docs/sdk-chain.md).

## Reports and verdicts

Each runner prints its report directory under `reports/`. That directory contains `result.json`, `run.log`, `installed-graph.json`, `source-files.json`, copied lane manifests, `playwright.json`, raw measurement files, and Playwright traces. `result.json` carries the run ID, start and end times, stage timings and the lifecycle verdict with the reasons that block a clean pass. `run.log` keeps the output of the run. See [the report fields](docs/verification.md). Open a trace with `npx playwright show-trace <path-to-trace.zip>`.

Real-wallet runners exit `0` only on `workflow-passed`. Protocol outcomes and health findings are recorded separately, so an applied transfer or verified signature stays in the report even when wallet, dApp, or contract findings force exit `1`. Pinned Temple, Kukai, Maroni, and Amami lifecycle runs require a reviewed entry in `fixtures/ambient-baseline.json` for the tested artifact digest. See [the ambient baseline policy](docs/ambient-baseline.md) for the exact service failures that can pass without blocking a run.

## Temporary disk space

Budget at least 4 GiB of free space per consumer or wallet run. One desktop wallet run used about 3 GB on a WSL host. Runners check for at least 4 GiB free on both the temporary workspace filesystem and the `reports/` filesystem before installing dependencies. Kukai preparation checks its artifact and temporary filesystems as well. Docker images and downloaded wallet artifacts need extra space.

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
- [Wallet release matrix](docs/release-matrix.md) explains how to declare and evaluate local release evidence.
- [Temple default picker](docs/temple-picker.md) covers Chrome Web Store and unpacked picker runs.
- [Temple request types](docs/request-types.md) covers RAW sign, forged-genesis OPERATION sign, and rejected operation checks.
- [Bounded Shadownet transfer](docs/bounded-shadownet-transfer.md) covers local controls, live transfer opt-in, and read-only reconciliation.
- [SDK chain suite](docs/sdk-chain.md) covers the Taquito cases on Tezbox, the lane differential, and the controls.
- [Taquito risk map](docs/taquito-risk-map.md) lists the changes between `v25.2.0` and `d2cba65d` and the case that covers each.
- [Kukai notes](docs/kukai.md) covers source build reproducibility, pinned lifecycle findings, hosted checks, and the local Tezbox variant.
- [Desktop wallet notes](docs/desktop-wallets.md) covers the Maroni and Amami pins, UI profiles, pairing, rejection behaviour, and findings.
