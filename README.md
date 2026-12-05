# Tezos wallet end-to-end tests

Real-wallet end-to-end harness for Beacon and Taquito across pinned dependency lanes (`stable`, `candidate`, `historical`). Test dApps expose all page controls programmatically on `window.dappApi`.

## Quickstart

Requires Ubuntu 24.04 (Linux/WSL), Node `24.22.1`, Python 3, Xvfb, and Playwright Chromium (`npx playwright install --with-deps chromium`). Network/transfer checks also require Docker and the pinned Tezbox image (`ghcr.io/tez-capital/tezbox:tezos-v25.2@sha256:02896feb500cd5383bb9985d6812db579aebf13bace2f78a5f97a8866efe3caf`).

```sh
npm ci --ignore-scripts
npm test
npm run build
npm run consumer:check -- --lane stable
npm run consumer:check -- --lane candidate
```

Real-wallet commands default to `stable` (add `-- --lane candidate` for the candidate lane):

```sh
npm run wallet:acquire && xvfb-run -a npm run temple:lifecycle
xvfb-run -a npm run temple:requests -- --lane candidate
npm run shadownet:preflight && xvfb-run -a npm run temple:shadownet:network -- --lane candidate
```

For full setup, lane updates, workflows, exit codes, and known baseline findings, see [the maintainer runbook](docs/verification.md). For release qualification, [declare and evaluate the Temple release matrix](docs/release-matrix.md) rather than treating successful harness checks as a release pass.

See [the ambient baseline policy](docs/ambient-baseline.md) for the exact wallet service failures that a lifecycle run can report without failing.

If you prepared Kukai with an older version of this harness, rerun `npm run kukai:acquire` to regenerate the manifest in code-unit order.

### Temporary disk space

Budget up to about 4 GiB of temporary space per consumer or wallet diagnostic run; one Umami stable run used about 3 GB on its WSL host. The runners require at least 4 GiB free on both the temporary-workspace and report filesystems before installing. Kukai preparation checks its artifact and temporary filesystems too. Docker images and downloaded wallet artifacts need additional space.

On WSL, the runners also require 4 GiB free on the mounted Windows drive storing the distro (the default is `C:`, even if it isn't mounted at `/mnt/c`). If you moved the distro to another drive, set `WALLET_WSL_HOST_DRIVE` to that drive letter, e.g. `D`. Removing Linux files after a run does not automatically shrink a WSL virtual disk.

The runners remove their workspace (including child-process scratch files) and browser/wallet profiles on exit. Reports and the normal npm cache are retained.

## Non-negotiable safety rules

- Never fund the public test account in `fixtures/account.json` on any public chain, and never use personal wallet profiles or keys.
- Never weaken verdicts, formal properties, or health checks, or filter out wallet/dApp failures to obtain a green result.
- Run real-wallet commands sequentially against shared public services; preserve failed reports rather than editing them for a new dependency graph.

## Measure dApp wire bytes

After installing Playwright Chromium, run `npm run build` and `npm run wire:measure`. The benchmark opens `/`, `/sandbox.html` and `/shadownet.html` in fresh Chromium browsers, with normal browser compression negotiation, against the same preview server as the Temple runner. It reports exact browser-to-preview TCP payload totals (both directions) and CDP request details. The totals do not include TCP/IP overhead, browser background traffic, wallet workflows, or RPC calls.

Run `node --test tests/beacon-picker-images.browser.mjs` after building to verify that cold loads fetch no picker images and the default Beacon picker fetches and displays them when opened.
