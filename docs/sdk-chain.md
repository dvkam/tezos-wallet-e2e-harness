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

- **Checks** must hold on every lane. They compare Taquito with a source that does not run Taquito code: receipts, balances, counters, storage and big map values read with plain `fetch`, the node's own forge, pack, typecheck and simulation RPCs, `octez-client` for keys and signatures, Base58Check and Ed25519 done in the test, and for waits the clock of the test or of the fault proxy. A receipt is always read from the block, never from the object Taquito returns.
- **Observations** describe the outcome in a form that is the same on every run of a lane: applied or rejected, error class and prototype chain, error ids, fees and limits, request shapes, retry counts. The differential compares them between lanes.

Keys are derived from the case name, so every run uses the same addresses and operation sizes.

A lane ends as `chain-passed` only when every case in `e2e/chain/case-ids.ts` ran once and all its checks held. A case that is missing, ran twice, crashed or made no check fails the lane. `--only` runs a subset for debugging and therefore never passes.

| Status | Meaning | Exit |
| --- | --- | --- |
| `chain-passed` | All pinned cases ran and held | 0 |
| `chain-known-failures` | All pinned cases ran, and every check that failed is on the list of known failures for this lane. The run prints them and `result.json` lists them | 0 |
| `chain-failed` | A case failed a check that is not on the list, crashed or did not run, or a listed check holds again. `result.json` lists the reasons | 1 |
| `control-caught` | A control run failed the checks, or crashed with the error, that the control names | 0 |
| `control-missed` | A control run did not fail where it must, or failed there for another reason | 1 |
| `failed`, `interrupted` | The runner itself stopped | 1 |

The report directory `reports/sdk-chain-<lane>-*/` holds `result.json`, `chain.json`, `installed-graph.json`, `source-files.json` and the lane manifests.

### Known failures

Some checks fail on a released Taquito for a reason that is known and not about to change. [`e2e/chain/known-failures.ts`](../e2e/chain/known-failures.ts) lists them by case, exact check name and lane, each with its reason. The list lets the lane status gate a release, and it excuses nothing else:

- A run whose only failed checks are listed for its lane ends as `chain-known-failures` with exit 0. The case still counts as failed, and the differential compares it as before.
- Another failed check fails the run, also inside a listed case. So does a crash.
- A listed check that holds again, or is no longer made, fails the run with "Remove this entry", so the list cannot go stale.
- An entry for one lane does not excuse the same failure on another lane.

| Case | Lanes | What fails |
| --- | --- | --- |
| `limits.too-low` | all three | With all three limits given and a storage limit that is too low, `contract.transfer` and `contract.originate` inject the operation. The node includes it as `backtracked` and takes the fee. `confirmation()` resolves and `errors` is empty. Only `status` says `backtracked`, and the case checks that it does. Six checks are listed, three for the transfer and three for the origination. |
| `signer.tz4` | `stable`, `candidate` | `SignResult.sig` of a tz4 key holds the 96 signature bytes behind the prefix of a generic 64-byte signature, and `octez-client` does not read it. `prefixSig` and `sbytes` are right. Taquito `fe00dd5b` fixes it, so the check holds on `remote`. |

When Taquito refuses the storage-limit operation before injection, the six checks hold, the run fails with "Remove this entry", and the entries go.

### Features a lane must have

A case can find that the installed Taquito lacks what it wants to test: a key type it cannot load, or `RpcClient.traceCode`. [`e2e/chain/features.ts`](../e2e/chain/features.ts) pins per lane, by its version, which of these must be there. Where the lane's version is known not to have the feature, the case records `supported: false` and stops. Where the feature is required, or the lane has no entry, the case fails. A build that loses a key type therefore fails on its own lane.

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

RPC faults come from `e2e/chain/fault-proxy.ts`, a proxy between Taquito and the node that answers chosen requests with a status, a delay, a redirect, a dropped connection or a rewritten body, and logs every request with the time it arrived. `rpc.fault.429` uses those times to check that a request is not repeated before the `Retry-After` the proxy sent has passed. `node.restart-during-confirmation` restarts the Octez node inside Tezbox with `asctl restart node` once the operations are in a block. A node drops its mempool when it stops, so a restart before inclusion loses the operation. That case is not covered.

Some outcomes Taquito does not produce on its own, so another client produces them and Taquito is judged on what it then reports:

- `confirmation.wallet-api` has `octez-client` inject a transfer of more than the balance with `--force`. The node includes it with status `failed`, and Taquito must report that status for it.
- `confirmation.contract-api` and `confirmation.wallet-api` each send a transfer with a fee of one mutez. The node accepts it and no baker includes it. `confirmation()` must give up when its timeout has passed, by the clock of the test: the timeout argument in the contract API, `confirmationPollingTimeoutSecond` in the wallet API.
- `failwith.payloads` calls a small contract that forwards to a failing entrypoint. Its own code succeeds and only the internal operation fails. Taquito must refuse the call in an estimate and before it sends.
- `limits.too-low` and the other cases built on `expectRejected` compare the `status` Taquito reports with the receipt, whenever an operation that should have been refused is in a block after all.

A case must also show that the condition it is about really happened:

- Every probe of the `rpc.fault.*` cases, `rpc.trace-code` and `estimate.mempool-filter` checks that the proxy applied its fault. The proxy counts a fault when it chooses it, so a request that is still stalled counts too.
- `node.restart-during-confirmation` checks that both confirmations are still pending when the node is restarted, and that a raw request fails while it is down.
- `counter.same-account-one-block` and `mempool.replacement` need two sends inside one block interval. Each reads from the chain whether the first operation was still in no block when the second send returned. An attempt that missed the interval is repeated, at most three times, and none of its results are recorded. When every attempt missed, the case ends with `PreconditionNotMet`. The lane then fails with the reason "Precondition not met, so the case shows nothing", and the differential reports the case as not run. It never counts as passed or as a difference between lanes.

Amounts and limits are read back from the node. `call.entrypoint` sends tez with a call, `batch.mixed` gives a call inside a batch its own amount, fee and limits, and `batch.failing-item` sends a batch in which every item has its own. The receipt and the balances must show exactly those values.

The `offline.*` cases inject nothing. `offline.forge-vs-node` and `offline.pack-vs-node` each generate 300 inputs from a seed and compare Taquito with the node byte for byte. The default seed is fixed in `e2e/chain/seed.ts` so every lane sees the same inputs. A failing check names the seed, the index and the input. Replay it or try other inputs with `--seed`:

```sh
npm run sdk:chain -- --lane remote --only offline --seed 12345
```

`offline.pack-vs-node` draws its values from thirteen leaf types: `int`, `nat`, `string`, `bytes`, `bool`, `unit`, `mutez`, `timestamp`, `address`, `key_hash`, `key`, `signature` and `chain_id`. Addresses are tz1 to tz3 and KT1, one contract address in three with an entrypoint. The public keys are Ed25519, secp256k1 and P-256 keys made without Taquito. Every lane gets the same values, so what 25.1.1 cannot pack is not among them: `offline.pack-edge` packs one key of every curve, BLS included, and a tz4 address and key hash. It records what each lane does and compares every result a lane does produce with the node. 25.1.1 refuses the BLS key and both tz4 values with `MichelsonTypeError`, the node packs them, and 25.2.0 packs them like the node.

`offline.michelson-encoder` does not stop at the node's typecheck, which a list in reverse order passes too. For each case a person wrote the Michelson value the encoder should produce. `octez-client` converts that text and the type to JSON, the node brings both values into its readable form with `normalize_data`, and the two forms must be equal.

`offline.forge-edge` records two inputs for which the local forger returns other bytes than the node on every lane: a `Left` with three arguments (`leftWithThreeArguments`) and a call with an empty entrypoint name (`entrypointEmpty`). Both show `sameBytes: false` in the observation. Neither is a check, because the node accepts the input and Taquito does not refuse it.

The test contracts in `e2e/chain/contracts.ts` were typechecked and converted to JSON by `octez-client` 25.2. `offline.micheline-parser` checks that each lane's parser produces the same JSON from the Michelson text.

## Differential between lanes

```sh
npm run sdk:chain:diff -- --stable reports/sdk-chain-stable-XXXX --candidate reports/sdk-chain-candidate-XXXX \
  --remote reports/sdk-chain-remote-XXXX --out reports/sdk-chain-diff
```

The report has one line per case, with the case status on each lane and one of four outcomes:

- `identical`: the observations, the failed checks and the crashes are the same on all three lanes.
- `intended change`: every difference matches an entry in `e2e/chain/intended-changes.ts`, and the line cites the Taquito commits.
- `regression`: a difference no entry explains, a case that passes on the older lane and not on the newer one, a check that fails or a crash on the newer lane and not on the older one, or a declared change that did not happen. Blocks.
- `not run`: the case has no result on a lane, or its precondition was not met there. Blocks.

An entry in `intended-changes.ts` pins the exact value on the older and on the newer lane at one path of one case's observation. It explains nothing else. To accept a new intended change, add an entry with the commit and have it reviewed. Do not loosen an observation to make two lanes equal.

The command exits 0 only with status `no-regression`. It refuses partial runs, control runs, runs with different seeds and runs from different harness sources.

Before trusting a difference, check that each lane repeats itself. `--repeat` compares several full runs of one lane and exits nonzero when a status, a failed check or an observation differs between them:

```sh
npm run sdk:chain:diff -- --repeat candidate reports/sdk-chain-candidate-AAAA reports/sdk-chain-candidate-BBBB reports/sdk-chain-candidate-CCCC
```

A case can fail the same way on every lane. That is an SDK defect that exists before and after the change, not a regression. The differential calls it `identical`, says on which lanes it fails, and the lane verdicts stay `chain-failed`.

"The same way" means the same failed checks, by name, and the same kind of crash. A case that is already red is still compared: a check that fails only on the newer lane, or a crash where the older lane only failed, is a regression. A check that fails only on the older lane needs a declared change for that case, like a case that starts to pass. Details of a check and error messages hold values of one run and are not compared.

## Controls

A control alters one installed SDK file in the isolated workspace after the installed-graph check, the way a broken build would differ, and names what must then happen: the check that fails in a case, or the error a case ends with. A named case that fails for another reason, for example because the node is gone, does not count, and a control whose text matches the file more than once is refused.

```sh
npm run sdk:chain -- --lane candidate --control preapply-errors-ignored
```

| Control | Alteration | What must happen |
| --- | --- | --- |
| `preapply-errors-ignored` | Taquito no longer throws when the preapply result holds errors | `failwith.payloads` fails "fail_string with explicit limits: Taquito refuses to send it" |
| `gas-buffer-negative` | Gas estimates come out 500 units too low | `origination.contract`, `call.entrypoint` and `estimate.vs-actual` end with `TezosOperationError` for `gas_exhausted.operation`: Taquito refuses the send before the case can check anything |
| `forge-entrypoint-tag` | The local forger loses the tag of the `set_delegate` entrypoint | `offline.forge-vs-node` fails "local forge equals the node for all ..." |
| `pack-int-tag` | PACK writes the wrong tag for integers | `offline.pack-vs-node` fails "local pack equals the node for all ..." |
| `gas-buffer-zero` | Gas estimates lose their margin of 100 units | No check fails. `origination.contract`, `call.entrypoint` and `estimate.vs-actual` must differ from the baseline |

Every control run so far used `--only` with the cases the control names, so each shows that those cases catch the alteration. None of them was run against the full suite.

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
- Operation kinds other than reveal, transaction, origination, delegation and `transfer_ticket`: no staking, voting, rollup, DAL or consensus key operation is sent.
- The wallet API beyond a plain transfer: confirmations, the status of an applied and of a failed transfer, and the polling timeout are checked. Originations, delegations, contract calls and batches through the wallet API are not.
- What the wallet API reports for a `backtracked` operation. The signer-backed wallet refuses the storage-limit operation, so the suite has none to show it.
- `errors` and `confirmation()` of the contract API for an included operation that is not applied. Only `status` is compared with the receipt.
- Confirmation timeouts other than the two above: the default of 180 seconds, and the read of the reference block that the wallet API of 25.2.0 and later bounds with the same setting.
- `Retry-After` in other forms than a number of seconds on a GET: an HTTP date, a POST, and the limit above which Taquito does not wait. `rpc.fault.429` records that `Retry-After: 120` is not retried, and checks the wait for one second only.
- PACK of types outside the thirteen leaf types and their pairs, options, unions, lists, sets and maps: lambdas, big map ids, tickets, contracts, BLS12-381 values, Sapling, timelocks, `never` and `operation`. BLS public keys and tz4 addresses are packed once each, in `offline.pack-edge`, and are not among the seeded values.
- `SignResult.sig` and `sbytes` for a payload with a watermark other than through an operation the node accepts. The signer cases check the three forms of one signature over a fixed payload.
- A contract call that sends tez through the wallet API, and the options of `withContractCall` other than amount, fee and the two limits.
- Browsers. The suite runs Taquito's CommonJS build under Node.js.

See the [Taquito risk map](taquito-risk-map.md) for the changes between `v25.2.0` and `d2cba65d` and the case that covers each.
