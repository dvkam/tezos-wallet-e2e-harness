# Beacon patch checks

The `remote` lane installs Beacon packages built from `ecadlabs/beacon-sdk-taquito-patches`, branch `taquito-patches`. This page maps the 22 commits after tag `v4.9.0-ecad` up to `ffe3153e7b6464373e8676000582ea74a3f5a86d` to what a dApp or wallet can observe, and to the check that catches a regression. The checks run against installed packages, never against Beacon source, and use only local relays.

## Run the checks

Build or verify the pinned packages once, then run one lane at a time:

```sh
node scripts/run-beacon.ts acquire
node scripts/run-beacon.ts regression --lane remote
node scripts/run-beacon.ts regression --lane candidate
node scripts/run-beacon.ts regression --lane stable
node scripts/run-beacon.ts regression --lane historical
```

`acquire` builds the nine packages from the commit in [`e2e/beacon/remote-packages.json`](../e2e/beacon/remote-packages.json) and fails unless every tarball matches its pinned SHA-512. Set `BEACON_SOURCE` to a local clone that has the commit to build without the network. The released lanes install `4.8.4-ecad` (`historical`), `4.8.5-ecad` (`stable`) and `4.9.0-ecad` (`candidate`) from the npm registry.

Each run installs its lane with `npm ci --ignore-scripts` into a new temporary directory, verifies the installed packages against the lane lockfile in `e2e/beacon/lanes/`, runs the checks, and writes `result.json`, `checks.json` and, for `remote`, `mutations.json` to a new `reports/beacon-regression-<lane>-*` directory. No real wallet, public relay or chain is involved, so these runs do not need the wallet lock.

The exit code is `0` for `beacon-checks-as-expected` and for `beacon-known-failures`:

| Status | Meaning |
| --- | --- |
| `beacon-checks-as-expected` | `remote`: every check passed and every mutant was killed. Released lane: every check gave the outcome recorded below. |
| `beacon-known-failures` | `remote` only: as above, except for the checks listed under [known failures](#known-failures-on-remote), which showed exactly what is recorded. The result lists them with the upstream fix. A check that failed is never counted as passed. |
| `beacon-regression` | On `remote`: a check did not pass, a known failure showed something else than recorded, or a peer had an uncaught error that is not on record as a known failure. |
| `beacon-controls-failed` | A mutant survived, made its check fail for another reason than the control names, left an uncaught error in a peer that the control does not name, no longer applies, or a check has no mutation control. |
| `beacon-expectation-drift` | A released lane gave another outcome than recorded, or failed for another reason than recorded, or a peer had an uncaught error. A recorded failure that now passes means the check no longer tells the versions apart. On `remote`: a known failure passed, so its record must be removed. |
| `beacon-incomplete` | A check threw, lost a peer or left no result (status `error`), a result is missing, mutation controls were skipped, a development option was used, or the packages do not match another pin of the same commit. |
| `interrupted` | The run got SIGINT, SIGTERM or SIGHUP. It killed its check processes and peers, closed its relays and removed both temporary directories. |
| `failed` | The runner itself failed, for example while installing the lane. |

`--only <id,id>` and `--no-mutations` are for development. Both give `beacon-incomplete` on every lane, also when `--only` names every check.

`node scripts/verify-beacon-interrupt.ts` is the control for interruption. For each of the three signals it starts a run of the stable lane, waits until the serializer check is burning CPU and two peers are up, sends the signal and requires exit code 1, status `interrupted`, no process of the run left and nothing of the run in the temporary directory.

The run prints a note when `fixtures/remote-sdk.json` pins another Beacon commit than this suite. Wallet runs on the `remote` lane then test other bytes than these checks did. When both name the same commit, any tarball they share must be byte-identical, or the run is incomplete.

## Patch map

`Ships` is "no" when a commit changes no file of a published package.

| Commit | Ships | What a dApp or wallet can observe | Failure it addresses | Check | Upstream test |
| --- | --- | --- | --- | --- | --- |
| `03dff6c7` | yes | A WalletConnect session without a Tezos account is reported as `InvalidSession` instead of a `TypeError` text. | An unreadable error in the dApp log. | None, see [not covered](#what-is-not-covered). | `WalletConnectSessionOwnership.test.ts` |
| `7c9e27cc` | yes | Matrix requests go to `/_matrix/client/v3` instead of `/_matrix/client/r0`. | Dependence on a legacy prefix that a homeserver may drop. | `matrix.api-prefix` | `MatrixClientApiVersion.test.ts` |
| `744c8050` | no | Nothing: compiler settings only. | | | `compiler-strictness.test.js` |
| `6e9fb4b9` | yes | Nothing intended: storage and Base58 code read arrays through checked access. | A read past the end of a list in storage code. | `serializer.wire-format` | `Client.test.ts`, `compiler-strictness.test.js` |
| `f8604ff6` | yes | Nothing intended: malformed Matrix user IDs are rejected as before. | A read past the end of a list in peer lookups. | `matrix.sync-filter.events-kept` (flow only) | `P2PCommunicationClient.test.ts`, `MatrixReliability.test.ts` |
| `6e0ec30a` | no | Nothing: CI and workspace scripts only. | | | `ci-route.test.js` |
| `c4bb7483` | yes | `beacon-ui` no longer carries its own React and Beacon copies or `dist/bundle.js`. A logger or debug flag set on one copy of `beacon-core` applies to every copy. | Two React copies on one page, and log settings that did not reach the UI package. | `ui.external-packages`, `logger.shared-state` | `LoggerDiagnostics.test.ts` |
| `26a83046` | yes | `PostMessageTransport.isAvailable()` accepts a pong only from the page itself. `Serializer` refuses messages above 767,813 bytes and strings above 1,048,576 characters. `openCryptobox` gives one error for every malformed input. | Another frame or page announcing an extension. Seconds of blocked page thread on an oversized message from a peer. Different errors for truncated and invalid boxes. | `postmessage.pong-origin`, `serializer.decode-bound`, `serializer.encode-bound`, `serializer.wire-format`, `cryptobox.malformed-input` | `PostMessageDiscovery.test.ts`, `Serializer.test.ts`, `crypto.test.ts` |
| `88fd9064` | yes | After a failed token renewal the client waits 5, 10, 20 seconds and so on, honours `retry_after_ms`, and ignores focus and online events during the wait. After `M_USER_DEACTIVATED` it stops and asks for a reload. | Login storms against a relay that is failing or rate limiting, and an identity swap that peers could not follow. | `matrix.renewal.backoff`, `matrix.renewal.retry-after`, `matrix.deactivation.stop` | `MatrixClient.test.ts`, `P2PTransportLifecycle.test.ts` |
| `9c1a2604` | yes | A WalletConnect approval holds only requested methods that the grant covers. Requests outside the session get an error. `changeAccount()` sends a session update. | A dApp receiving a method the user did not grant. | `wc.granted-methods`, `wc.account-change`, `wc.account-change.fast-answer`, `wc.account-change.dapp-offline`, `wc.account-change.relay-refuses` | `WalletWalletConnectTransport.test.ts`, `WalletConnectAccountChange.test.ts` |
| `3af796c0` | yes | The approved session holds an account on the network shown to the user only. | Approving one network also granted every other proposed chain. | `wc.consent-network` | `WalletClientWalletConnect.test.ts` |
| `e1f0cf89` | yes | On sessions where both sides agree, requests carry a reference and the dApp delivers the matching acknowledgement once. | Acknowledgements that could not be matched to a request, so a request deadline covered the whole approval. | `wc.request-ack.correlation`, `wc.request-ack.end-to-end` | `WalletConnectRequestAck.test.ts` (dApp and wallet) |
| `29884de1` | yes | Nothing intended: session keys are derived once per peer and key pair. | Several milliseconds of work per encrypted message. | `session-keys.per-peer` | `CommunicationClientSessionKeys.test.ts` |
| `4bcf506b` | yes | Nothing intended in a two-member room. An event whose ID is an `Object` property name is no longer dropped. | Quadratic work per sync in large rooms. | `matrix.sync-filter.events-kept` (flow only) | `MatrixRoom.test.ts` |
| `4bb1cc20` | yes | Discovery asks two relays first and the others after a failure or one second. | Eight probes per cold start. | `matrix.relay-probe.two-first`, `matrix.relay-probe.dead-first`, `matrix.relay-probe.slow-first`, `matrix.relay-probe.lying-first` | `P2PDiscoveryProbes.test.ts` |
| `65f8e861` | yes | Removing a dApp, or changing its account, leaves other dApps' permissions alone. | Another dApp losing its grant for the same account. | `wallet.permissions.remove-peer`, `wallet.permissions.change-account` | `PermissionManager.test.ts`, `WalletPeerModels.test.ts` |
| `da30b976` | no | Nothing: a benchmark. | | | |
| `1e755cb8` | no | Nothing: benchmark data. | | | |
| `2a803e05` | no | Nothing at run time. `npm run prebuild` no longer exists; `npm run build:packages` generates the wallet lists itself. | `build:packages` failing on a fresh clone. | `node scripts/run-beacon.ts acquire` builds this commit. | |
| `5b7f760d` | yes | The client uploads a sync filter and no longer receives its own messages, presence or account data. | A full `/sync` round trip per sent message. | `matrix.sync-filter.upload`, `matrix.sync-filter.events-kept` | `MatrixSyncFilter.test.ts` |
| `bb484c6e` | yes | Removing a dApp also removes rows that name it only in `senderId`. | A stale permission row after its peer was removed. | `wallet.permissions.both-sender-ids` | `WalletPeerModels.test.ts` |
| `ffe3153e` | yes | `changeAccount()` to another network, or to fewer methods than the dApp required, throws `WalletConnectPairingRequiredError` and sends nothing. | An opaque "Non conforming namespaces" error from sign-client. | `wc.account-change` | `session-update.test.ts`, `WalletWalletConnectTransport.test.ts` |

## Recorded outcomes by lane

`remote` must pass every check that is not a [known failure](#known-failures-on-remote). The other columns are what the released versions do, recorded in [`e2e/beacon/catalogue.ts`](../e2e/beacon/catalogue.ts) with the reason for every entry that is not a failure.

| Check | historical 4.8.4 | stable 4.8.5 | candidate 4.9.0 | remote |
| --- | --- | --- | --- | --- |
| `serializer.wire-format` | pass | pass | pass | pass |
| `serializer.decode-bound` | timeout | timeout | fail | pass |
| `serializer.encode-bound` | timeout | timeout | fail | pass |
| `cryptobox.malformed-input` | fail | fail | fail | pass |
| `session-keys.per-peer` | pass | pass | pass | pass |
| `logger.shared-state` | fail | fail | fail | pass |
| `ui.external-packages` | fail | fail | fail | pass |
| `postmessage.pong-origin` | fail | fail | fail | pass |
| `matrix.api-prefix` | fail | fail | fail | pass |
| `matrix.relay-probe.two-first` | fail | fail | fail | pass |
| `matrix.relay-probe.dead-first` | pass | pass | pass | pass |
| `matrix.relay-probe.slow-first` | fail | fail | pass | pass |
| `matrix.relay-probe.lying-first` | pass | pass | pass | pass |
| `matrix.renewal.backoff` | fail | fail | fail | pass |
| `matrix.renewal.retry-after` | fail | fail | fail | pass |
| `matrix.deactivation.stop` | fail | fail | fail | pass |
| `matrix.sync-filter.upload` | fail | fail | fail | pass |
| `matrix.sync-filter.events-kept` | fail | fail | pass | pass |
| `wallet.permissions.remove-peer` | fail | fail | fail | pass |
| `wallet.permissions.change-account` | not applicable | not applicable | fail | pass |
| `wallet.permissions.both-sender-ids` | fail | fail | fail | pass |
| `wc.consent-network` | not applicable | not applicable | fail | pass |
| `wc.granted-methods` | not applicable | not applicable | fail | pass |
| `wc.request-ack.correlation` | fail | fail | fail | pass |
| `wc.request-ack.end-to-end` | not applicable | not applicable | fail | pass |
| `wc.account-change` | not applicable | not applicable | fail | pass |
| `wc.account-change.fast-answer` | not applicable | not applicable | fail | fail, known |
| `wc.account-change.dapp-offline` | not applicable | not applicable | fail | fail, known |
| `wc.account-change.relay-refuses` | not applicable | not applicable | fail | pass, known |

Every outcome is recorded with its reason. A recorded failure lists the problems the check reports on that lane, in order, as exact text; a pattern stands only where a duration or a count of timed retries varies between runs. Only that reason satisfies the record. A check that fails for another reason is a regression on `remote` and drift on a released lane, so a broken relay, a dead peer or a worse defect cannot pass as the failure that was recorded. "Not applicable" must give the recorded reason, and a timeout counts only on the two serializer checks of 4.8.x.

Checks that pass on a released lane guard new code rather than show an old fault: the wire format, the session key cache, the two-step relay probe and the sync filter. Their mutation controls show that they can fail. `timeout` means the version did not finish within four minutes: 4.8.x encodes and decodes large payloads in quadratic time. 4.8.x has no WalletConnect transport in `beacon-wallet` and no `changeAccount()`, and it never renews an expired Matrix token.

## Known failures on remote

A defect of the pinned commit can be recorded in the catalogue with the upstream pull request that fixes it: a check that fails, or a check that passes while a peer is left with an uncaught error. The check must then show exactly what is recorded, by the problems it reports or by the text of the uncaught error. The run reports `beacon-known-failures` and lists the record; once the check passes cleanly, the run is `beacon-expectation-drift` until the record is removed. A record therefore cannot outlive its defect, and it hides no other failure.

At `ffe3153e` the records are about `WalletClient.changeAccount()` over WalletConnect, which waits for the dApp's answer to the session update. [Pull request 318](https://github.com/ecadlabs/beacon-sdk-taquito-patches/pull/318) makes the change complete once the relay has the update.

- `wc.account-change.fast-answer`: when the dApp answers before the relay has confirmed the wallet's publish, sign-client 2.18.0 drops the answer. The call stays pending and the wallet keeps the old account while the dApp uses the new one.
- `wc.account-change.dapp-offline`: when the dApp is offline, the call waits for it. The default run keeps the dApp away for 8 seconds and fails because the call is still pending after 3. After five minutes the call gives up and the wallet keeps the old account, but the relay still delivers the update, so a dApp that returns later switches alone. That case takes more than five minutes and is not in the default run: `BEACON_DAPP_ABSENCE_SECONDS=320 node e2e/beacon/run-checks.ts <lane directory> <lane directory> wc.account-change.dapp-offline`.
- `wc.account-change.relay-refuses`: the check passes on the pinned commit, but only after six minutes, and the wallet is left with an unhandled rejection. sign-client gives up the publish after one minute and the wallet then waits five more for the dApp. When that wait ends, `createDelayedPromise` in `@walletconnect/utils` 2.18.0 rejects the caller and also keeps a second rejected promise that nothing handles (`Error` with an empty message). With the fix the wallet does not wait, the call fails after one minute and no error goes uncaught. The record is the text of that error; the check keeps its mutation control because it passes.

`wc.account-change` gives the dApp's answer 300 ms and covers everything else about account changes. Remove the records when `e2e/beacon/remote-packages.json` moves to a commit that contains the fix.

## Mutation controls

[`e2e/beacon/mutations.ts`](../e2e/beacon/mutations.ts) lists single edits to the installed `remote` packages. Each undoes one patched behaviour, for example "accept a pong from any origin" or "approve methods the grant does not cover". The runner applies one edit to a copy of the lane directory, runs the checks that must catch it, and restores the file.

A mutant counts as killed only when each of those checks fails with exactly the problems its control names; `mutations.json` keeps the detail of every kill. A check that fails for another reason has not shown that it notices the edit, and the run is `beacon-controls-failed`. An edit whose text is no longer in the package is reported as stale, so a refactoring upstream cannot silently disable a control.

Every check that must pass on `remote` has at least one control. A check that is known to fail has none while its record stands: it fails without any edit, so it is not run against mutants and the result lists it under `mutants.withoutControl`.

## Local relays

- [`e2e/beacon/support/matrix-relay.ts`](../e2e/beacon/support/matrix-relay.ts) serves the Matrix endpoints Beacon uses under `r0` and `v3`, the relay's `/_synapse/client/beacon/info` probe and its signature login, with TLS from a certificate made for the run. Several relays share one state. It applies sync filters as the Matrix specification describes, and can fail probes, logins and filters, expire tokens, repeat or hold messages, and go down.
- [`e2e/beacon/support/wc-relay.ts`](../e2e/beacon/support/wc-relay.ts) is a WalletConnect relay: the `irn` publish and subscribe calls of sign-client over a WebSocket, with a mailbox. It can hold, reorder, repeat and drop deliveries. Payloads stay encrypted between the two sign-clients. Both relays record every delivery, so a check can count how often a message reached its receiver.
- Each dApp or wallet runs in its own Node process ([`peer.ts`](../e2e/beacon/support/peer.ts)) with a file as `localStorage`. Connections to anything but loopback are refused and recorded.

Each peer tells the runner at once when a connection is refused or an error goes uncaught, so the record survives the end of the process. Hosts outside the machine that a peer tried to reach are listed per check and summed in `refusedHosts` of the result. The guard covers TCP opened in the peer's main thread; the header of [`net-guard.ts`](../e2e/beacon/support/net-guard.ts) lists what it does not cover. An uncaught error or unhandled rejection in a peer is a finding: it makes the run `beacon-regression` on `remote` and `beacon-expectation-drift` on a released lane, whatever the check concluded. It is reported with its text and, where it was created inside an installed package, that file and position. A peer that ends without being stopped leaves its check without a verdict: status `error`.

The peers are Node processes, not browser pages. They load the CommonJS build of each package (`dist/cjs`); pages and wallets bundle `dist/esm`, which these checks do not exercise. The lockfiles in `e2e/beacon/lanes/` were resolved on their own, so a few transitive packages differ in patch version from `consumers/*`, for example lru-cache and, on 4.8.x, ws. They need three shims that a browser does not: `fake-indexeddb` for the dApp's WalletConnect storage, a `window` object without a document, and removal of Node's global `WebSocket`, because sign-client 2.18.0 expects the `ws` package there.

## Interoperability

A dApp built with one lane must keep working with a wallet built with another. `interop` installs both lanes and runs the dApp and the wallet as separate processes on the local relays:

```sh
node scripts/run-beacon.ts interop --dapp remote --wallet candidate --upgrade-from candidate
node scripts/run-beacon.ts interop --dapp candidate --wallet remote --upgrade-from candidate
node scripts/run-beacon.ts interop --dapp candidate --wallet candidate
```

`--upgrade-from` names an older lane for the two upgrade scenarios: the older version pairs and signs, stops, and the lane under test continues on the same stored state. The run writes `result.json` and `scenarios.json` to `reports/beacon-interop-<dApp>-dapp-<wallet>-wallet-*`. The result names the harness commit and whether the source was changed. The exit code is `0` only for `beacon-interop-passed`:

| Status | Meaning |
| --- | --- |
| `beacon-interop-passed` | Every scenario did what the lane names call for: it passed, failed exactly as recorded for the lane on the side that decides it, or was not applicable for the recorded reason. No peer had an uncaught error other than one recorded for its lane. |
| `beacon-interop-failed` | A scenario failed, timed out, failed for another reason than recorded, ran or did not run against what the lane names call for, or a peer had an uncaught error that is not on record for its lane and that scenario. |
| `beacon-expectation-drift` | A scenario recorded as failing with one of these lanes passed, or an uncaught error recorded for one of these lanes did not occur. The record is out of date. |
| `beacon-incomplete` | A scenario threw, lost a peer or left no result, a result is missing, or `--only` was used. |
| `interrupted`, `failed` | As for the regression runs. |

| Scenario | What must hold |
| --- | --- |
| `p2p.session` | Pairing, permission, sign and operation requests work over Matrix. |
| `p2p.restart-both` | After both processes restart on their stored state, the dApp signs without pairing again. |
| `p2p.relay-loss-during-request` | A request that is open while every relay is down for six seconds is answered after the relays return. The relays go down once the dApp has the wallet's acknowledgement. |
| `p2p.relay-loss-before-ack` | The same, but the relays go down at once when the wallet application is shown the request, so the wallet's acknowledgement is lost. The wallet must have tried to send a message and failed while the relays were down. The request is still answered, and the failed send leaves no uncaught error in the wallet. |
| `p2p.duplicate-delivery` | A request and its response that the relay delivers twice are handled once. |
| `p2p.out-of-order` | Two requests that reach the wallet in reverse order each get their own response. |
| `p2p.two-dapps` | Two dApps paired with one wallet each get their own responses. |
| `p2p.upgrade-dapp-in-place` | A dApp upgraded on the storage of the older version keeps its account and pairing. |
| `p2p.upgrade-wallet-in-place` | A wallet upgraded on the storage of the older version keeps its peer and permission. |
| `p2p.disconnect-during-request` | When the wallet disconnects during an open request, the dApp is told that the channel closed and can pair and sign again. |
| `p2p.disconnect-ends-open-request` | When the wallet disconnects during an open request, the request ends with an error. |
| `p2p.stale-pairing` | A pairing request whose dApp is gone does not keep the wallet from pairing with another dApp. |
| `wc.session` | Pairing, permission, sign and operation requests work over WalletConnect. |
| `wc.relay-loss-during-request` | A request that is open while the WalletConnect relay is down for five seconds is answered after it returns. |
| `wc.duplicate-delivery` | A WalletConnect request and response that the relay delivers twice are handled once. |
| `wc.expired-pairing` | A pairing URI past its expiry is refused and shows the wallet application nothing. |
| `wc.plain-wallet` | A Beacon dApp pairs and signs with a WalletConnect wallet that knows nothing of Beacon's acknowledgement convention, and sends it no extra parameters. |

A scenario that injects a fault also checks, from the relay's own record, that the fault happened: that the relay served nothing while down, had not taken the wallet's acknowledgement before it went down, held two messages, or delivered a message twice. The wallet's own record of its requests shows that a send failed while the relays were down. The two duplicate-delivery scenarios count deliveries per message and receiver. Over Matrix the relay repeats to each side only what the other side sent, and the scenario requires that the wallet was sent the request twice and the dApp the acknowledgement and the response twice each. Over WalletConnect it requires two deliveries of the session request and two of its response.

The verdict works out from the lane names which scenarios must run. The four WalletConnect scenarios with a Beacon wallet must run when the wallet lane is `candidate` or `remote`, and must report themselves not applicable when it is 4.8.x, which has no WalletConnect transport in `beacon-wallet`. An upgrade scenario must run when `--upgrade-from` names another lane than the side it upgrades. A scenario that says "not applicable" where the lanes call for a run fails the pairing, so a build that lost a transport cannot pass as an old one.

Three scenarios fail with released versions. [`interopSpecs`](../e2e/beacon/checks/interop.ts) records each with the side whose version decides it, the lanes that show it on that side, and the exact problem reported:

- `p2p.disconnect-ends-open-request` fails with a dApp of every version, `remote` included: the dApp reports `CHANNEL_CLOSED` but leaves the request pending. That the dApp is told and can pair and sign again is judged apart from it, in `p2p.disconnect-during-request`, and must hold with every version.
- `wc.plain-wallet` fails with a 4.8.x dApp, which accepts a WalletConnect acknowledgement that names no request. 4.9.0-ecad and later ignore it.
- `p2p.duplicate-delivery` fails with a 4.8.4 wallet, which shows its application a request again when the relay delivers it a second time after the answer. 4.8.5 and later show it once.

With such a lane on that side the scenario must fail in exactly that way. The failure is then listed under `sameAsRelease` in the result and does not fail the pairing, because the pairing is no worse than the release. Another failure, a timeout or a thrown scenario fails the pairing. A pass is `beacon-expectation-drift`.

One scenario passes with released versions but leaves an uncaught error, recorded in the same way with its exact text:

- `p2p.relay-loss-before-ack` with a 4.8.x wallet leaves `Wallet: unhandled rejection: TypeError: fetch failed`. A 4.8.x wallet does not wait for its acknowledgement to be sent, and nothing handles the failure when the relay is gone. 4.9.0-ecad and later log it, and `remote` must too.

With a 4.8.x wallet exactly that error must occur; it is listed under `sameAsRelease`. If it does not occur, the run is `beacon-expectation-drift`. With any other wallet, and in any other scenario, the same error is a finding and fails the pairing, as every uncaught error does.

All of this holds in every pairing, so a run with one release on both sides verifies the records for that release:

```sh
node scripts/run-beacon.ts interop --dapp candidate --wallet candidate
node scripts/run-beacon.ts interop --dapp stable --wallet stable
node scripts/run-beacon.ts interop --dapp historical --wallet historical
```

### Public relay smoke

One scenario leaves the machine. `public.p2p-smoke` pairs a `remote` dApp with a `remote` wallet over the SDK's default Matrix relays and signs once. It shows the patched client against the real homeserver, including the sync filter. Each peer must upload a sync filter and get an answer to a `/sync` request that names it.

```sh
node scripts/run-beacon.ts public-smoke
```

The run shares those relays with wallet runs, so it takes the same machine-wide run lock and fails at once while another run holds it. The peers may reach `beacon-node-1.octez.io` to `beacon-node-8.octez.io`, the SDK's default relays, and nothing else; other hosts they try are listed in the result. No other check or scenario may name a host outside the machine: a peer that is given one is refused before it starts.

## What is not covered

- `03dff6c7` has no check. Only the text of a logged error changes. sign-client 2.18.0 refuses the session update that the commit describes on both ends when the session has a required chain, as every Beacon dApp proposal has. A session approved without an account answers `ABORTED_ERROR` on 4.9.0 and on the patched build alike.
- `f8604ff6` and `4bcf506b` are covered only by a normal pairing flow. No check sends a malformed sender ID or an event ID such as `constructor`.
- `postmessage.pong-origin` dispatches message events on a stand-in `window`. No check loads the SDK in a browser page with a second origin.
- The sync filter is tested against the local relay's reading of the Matrix specification, in two variants for how invites carry room state. Against a Synapse homeserver only the public relay smoke exercises it: one pairing and one signature.
- A 429 that carries only the HTTP `Retry-After` header, without `retry_after_ms` in the body, is not checked.
- `matrix.renewal.backoff` watches 28 seconds. It sees the waits of about 5 and 10 seconds, not the later ones or the 300 second cap.
- `serializer.decode-bound` feeds text that is no valid message. It shows that a string of exactly the limit is not refused for its size and that a longer one is, not that a valid message of that length decodes; `serializer.encode-bound` round-trips the largest valid message.
- `wc.account-change.relay-refuses` takes six minutes on the pinned commit, more than half of a `remote` run.
- The CDN bundles (`walletbeacon.*.min.js`) are not built by `build:packages` and are not tested.
- Two tabs of one dApp are not covered: the peers are Node processes without `BroadcastChannel` leadership as a browser has it.
- Upgrades in place use the file that stands in for `localStorage`. IndexedDB content of a browser profile, where the dApp keeps WalletConnect sessions, is not carried over.
- Apart from the public relay smoke, no run uses a public relay. No run uses a real wallet or a public WalletConnect relay.
