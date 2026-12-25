# SDK chain suite

`sdk:chain` drives Taquito against a local Tezbox chain with no wallet and no browser. It answers one question before a release: does a new Taquito build change what an application sees? The wallet runners cover Beacon and wallet flows. This suite covers the operations and pure functions behind them.

```sh
npm run sdk:chain -- --lane stable
npm run sdk:chain -- --lane candidate
npm run sdk:chain -- --lane remote
```

Pull the pinned Tezbox image first, as for `temple:transfer`. A run needs about 4 GiB of free space and takes about 10 minutes, longer on a busy machine. No wallet lock is needed. Run at most two Tezbox suites at once.

## What a run does

1. Copies the source tree and the lane lockfile into an isolated temporary workspace, as the wallet runners do.
2. Runs `npm ci --ignore-scripts` and `scripts/verify-installed.ts`, the same installed-graph check.
3. Typechecks the workspace with `tsc --noEmit`, so a type-level break in the lane's Taquito stops the run.
4. Checks that each `@taquito/*` package the suite imports resolves to the top of the workspace `node_modules` at the lane's version.
5. Starts Tezbox, funds the case accounts with `octez-client`, and runs the cases, four at a time. Cases that restart the node run alone at the end.
6. Writes `chain.json` and judges it with `scripts/chain-verdict.ts`.

The suite imports `@taquito/taquito`, `signer`, `rpc`, `utils`, `michel-codec`, `local-forging`, `michelson-encoder`, `http-utils` and `core`. Every lane installs them as dependencies of `@taquito/taquito`, so the lane lockfiles did not change.

## How a case is judged

Each case records two things.

- **Checks** must hold on every lane. They compare Taquito with a source that does not run Taquito code: receipts, balances, counters, storage and big map values read with plain `fetch`, the node's own forge, pack, typecheck and simulation RPCs, `octez-client` for keys and signatures, and Base58Check and Ed25519 done in the test. A receipt is always read from the block, never from the object Taquito returns.
- **Observations** describe the outcome in a form that is the same on every run of a lane: applied or rejected, error class and prototype chain, error ids, fees and limits, request shapes, retry counts. The differential compares them between lanes.

Keys are derived from the case name, so every run uses the same addresses and operation sizes.

A lane ends as `chain-passed` only when every case in `e2e/chain/case-ids.ts` ran once and all its checks held. A case that is missing, ran twice, crashed or made no check fails the lane. `--only` runs a subset for debugging and therefore never passes.

| Status | Meaning | Exit |
| --- | --- | --- |
| `chain-passed` | All pinned cases ran and held | 0 |
| `chain-failed` | A case failed, crashed or did not run. `result.json` lists the reasons | 1 |
| `control-caught` | A control run failed in the expected cases | 0 |
| `control-missed` | A control run did not fail where it must | 1 |
| `failed`, `interrupted` | The runner itself stopped | 1 |

The report directory `reports/sdk-chain-<lane>-*/` holds `result.json`, `chain.json`, `installed-graph.json`, `source-files.json` and the lane manifests.

## Cases

| Group | Cases |
| --- | --- |
| Basic operations | `transfer.implicit`, `reveal.explicit`, `origination.contract`, `call.entrypoint`, `view.onchain`, `batch.mixed`, `delegation.set-unset` |
| Failures | `batch.failing-item`, `limits.too-low`, `balance.insufficient`, `failwith.payloads` |
| Estimation | `estimate.vs-actual`, `estimate.mempool-filter` |
| Counters, mempool, fees | `counter.same-account-one-block`, `counter.two-accounts-one-block`, `mempool.replacement`, `fee.max-fee-mutez` |
| Data | `bigmap.read-write`, `ticket.mint-transfer`, `entrypoint.names`, `strings.unicode-and-large`, `batch.large`, `micheline.depth-onchain`, `events.emit`, `contract.cache`, `rpc.wire-paths` |
| Signers | `signer.tz1`, `signer.tz2`, `signer.tz3`, `signer.tz4`, `signer.tz5` |
| RPC faults | `rpc.fault.429`, `rpc.fault.5xx`, `rpc.fault.retry-options`, `rpc.fault.timeout`, `rpc.fault.redirect`, `rpc.fault.injection`, `rpc.trace-code`, `rpc.constants` |
| Confirmation | `confirmation.contract-api`, `confirmation.wallet-api`, `node.outage-during-confirmation`, `node.restart-during-confirmation` |
| Pure functions | `offline.forge-vs-node`, `offline.forge-edge`, `offline.depth-limits`, `offline.pack-vs-node`, `offline.pack-edge`, `offline.hex`, `offline.validation`, `offline.signer-keys`, `offline.micheline-parser`, `offline.michelson-encoder` |

RPC faults come from `e2e/chain/fault-proxy.ts`, a proxy between Taquito and the node that answers chosen requests with a status, a delay, a redirect, a dropped connection or a rewritten body, and logs every request. `node.restart-during-confirmation` restarts the Octez node inside Tezbox with `asctl restart node` once the operations are in a block. A node drops its mempool when it stops, so a restart before inclusion loses the operation. That case is not covered.

The `offline.*` cases inject nothing. `offline.forge-vs-node` and `offline.pack-vs-node` each generate 300 inputs from a seed and compare Taquito with the node byte for byte. The default seed is fixed in `e2e/chain/seed.ts` so every lane sees the same inputs. A failing check names the seed, the index and the input. Replay it or try other inputs with `--seed`:

```sh
npm run sdk:chain -- --lane remote --only offline --seed 12345
```

The test contracts in `e2e/chain/contracts.ts` were typechecked and converted to JSON by `octez-client` 25.2. `offline.micheline-parser` checks that each lane's parser produces the same JSON from the Michelson text.

## Differential between lanes

```sh
npm run sdk:chain:diff -- --stable reports/sdk-chain-stable-XXXX --candidate reports/sdk-chain-candidate-XXXX \
  --remote reports/sdk-chain-remote-XXXX --out reports/sdk-chain-diff
```

The report has one line per case, with the case status on each lane and one of four outcomes:

- `identical`: the observations are equal on all three lanes.
- `intended change`: every difference matches an entry in `e2e/chain/intended-changes.ts`, and the line cites the Taquito commits.
- `regression`: a difference no entry explains, a case that passes on the older lane and not on the newer one, or a declared change that did not happen. Blocks.
- `not run`: the case has no result on a lane. Blocks.

An entry in `intended-changes.ts` pins the exact value on the older and on the newer lane at one path of one case's observation. It explains nothing else. To accept a new intended change, add an entry with the commit and have it reviewed. Do not loosen an observation to make two lanes equal.

The command exits 0 only with status `no-regression`. It refuses partial runs, control runs, runs with different seeds and runs from different harness sources.

Before trusting a difference, check that each lane repeats itself. `--repeat` compares several full runs of one lane and exits nonzero when a status or an observation differs between them:

```sh
npm run sdk:chain:diff -- --repeat candidate reports/sdk-chain-candidate-AAAA reports/sdk-chain-candidate-BBBB reports/sdk-chain-candidate-CCCC
```

A case can fail the same way on every lane. That is an SDK defect that exists before and after the change, not a regression. The differential calls it `identical`, says on which lanes it fails, and the lane verdicts stay `chain-failed`.

## Controls

A control alters one installed SDK file in the isolated workspace after the installed-graph check, the way a broken build would differ, and names the cases that must then fail.

```sh
npm run sdk:chain -- --lane candidate --control preapply-errors-ignored
```

| Control | Alteration | Cases that must fail |
| --- | --- | --- |
| `preapply-errors-ignored` | Taquito no longer throws when the preapply result holds errors | `failwith.payloads` |
| `gas-buffer-negative` | Gas estimates come out 500 units too low | `origination.contract`, `call.entrypoint`, `estimate.vs-actual` |
| `forge-entrypoint-tag` | The local forger loses the tag of the `set_delegate` entrypoint | `offline.forge-vs-node` |
| `pack-int-tag` | PACK writes the wrong tag for integers | `offline.pack-vs-node` |
| `gas-buffer-zero` | Gas estimates lose their margin of 100 units | none. `origination.contract`, `call.entrypoint` and `estimate.vs-actual` must differ from the baseline |

`gas-buffer-zero` is the control for the differential. Every operation still applies and every check still holds, so the lane verdict cannot see it. The runner compares the observations with an unaltered run of the same lane, named with `--baseline`, and the control counts as caught only when the named cases differ:

```sh
npm run sdk:chain -- --lane candidate --control gas-buffer-zero --baseline reports/sdk-chain-candidate-XXXX \
  --only origination.contract,call.entrypoint,estimate.vs-actual
```

`preapply-errors-ignored` is the control for reading receipts from the node. With it Taquito returns a normal operation object for a call the chain rejects, and only the raw receipt and the account's counter and balance show the failure.

## Not covered

- Sapling. `@taquito/sapling` is not in the lane lockfiles. `rpc.constants` checks only that Sapling diff offsets are validated before a request.
- The risk map lists every changed area without a case under "Changes the suite does not exercise".
- A chain reorganisation. One Tezbox node does not fork, so `OperationReorgError` and re-inclusion in the wallet API are not exercised.
- `atExactBlock()` and `@taquito/tzip16`, which read `script.storage` directly. `contract.cache` and `ticket.mint-transfer` only record which form of the script an abstraction holds.
- `BeaconWallet`. It needs a wallet. The wallet runners and the Beacon tests own it.
- `@taquito/remote-signer`, `@taquito/tezosx`, `@taquito/contracts-library`, `@taquito/ledger-signer`, `@taquito/tzip12`, `@taquito/tzip16` and `@taquito/timelock`. The lanes do not install them.
- FA2 transfers. `ticket.mint-transfer` covers tickets instead.
- Browsers. The suite runs Taquito's CommonJS build under Node.js.

See the [Taquito risk map](taquito-risk-map.md) for the changes between `v25.2.0` and `d2cba65d` and the case that covers each.
