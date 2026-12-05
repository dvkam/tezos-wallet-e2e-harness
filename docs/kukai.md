# Kukai artifact reproducibility

Kukai is pinned by source only. `npm run kukai:acquire` builds commit `1b79adc438dd4b54f1526c489fcd154e1302f802` with Node `22.23.4`. `npm run kukai:verify` checks the built files against that machine's preparation manifest. The manifest hash identifies that preparation, not a canonical cross-machine build.

On December 5, 2026 on Ubuntu Linux x86-64, two clean acquisitions into separate `KUKAI_ARTIFACT_ROOT` directories each produced 356 files. Comparing every path, byte count, and SHA-256 hash across the two manifests found 354 identical files. Two outputs differed:

| Output | Build A | Build B |
| --- | --- | --- |
| `dist/index.html` | References `runtime.93438d3b89363c0e.js` | References `runtime.4970a01eb788019a.js` |
| Webpack runtime | `dist/runtime.93438d3b89363c0e.js` | `dist/runtime.4970a01eb788019a.js` |

Both the runtime bytes and the filenames differed. Hashing only the ordered `files` array as compact JSON without the preparation timestamp or other metadata produced `56b4024078ea4aa791ee56f82fa4c8648974bcf9e1bf6c8925dd5de3e2e41bf9` for Build A and `657768c32d6d228e00d0a4f427775f6e72d7349b6287338ce927773f93d4f042` for Build B. Neither hash acts as a canonical pin.

## Pinned lifecycle health (#15)

On December 5, 2026, the same verified Build A ran against the `stable` and `candidate` dApp graphs on Chromium `156.0.8078.4`. Each graph completed three full lifecycle attempts with zero skips and zero retries, including the independent signature and changed-payload checks. Both batches exited `1` with `workflow-passed-with-wallet-findings`. The dApp was clean, and every attempt recorded the same nine wallet findings. Keep this coverage diagnostic.

- **Wallet startup discovers retired relay endpoints.** Each attempt recorded `net::ERR_NAME_NOT_RESOLVED` and a matching console error for `https://beacon-node-1.beacon-server-{1,2,3,4}.papers.tech/_synapse/client/beacon/info`. Kukai's `UriHandlerComponent.connectApp` supplies only an Octez `EUROPE_WEST` override. The embedded Beacon Matrix transport `4.8.0` in `P2PCommunicationClient` merges that override into its defaults and probes the four remaining regions during startup. Independent host lookups also failed for those four names. An Octez control resolved, and browser traces recorded successful Octez logins and syncs.
- **Beacon v3 disconnect envelope throws an unresolved error.** In all six traces, `TypeError: Cannot read properties of undefined (reading 'type')` fired 391 to 511 ms after the API disconnect action. The built wallet stack is `main.7b183eb9632f11ed.js:1:1262632` through `handleResponse` at `:1:1263261`, inside embedded wallet SDK `4.8.0` `WalletClient.connect`, which reads `typedMessage.message.type` for v3. Both dApp graphs serialize `peer.version` in `Client.sendDisconnectToPeer` with a top-level `type` and no nested `message`. A separate instrumented stable-lane run with the same wallet bytes paused in that handler and read three fields of the decrypted message: `{"version":"3","type":"disconnect","hasMessage":false}`. The handler then threw the same TypeError. The candidate trace was not instrumented. That error does not mean local account clearing or the exact signature failed.

Owners should reproduce the retired-region probe in a Matrix configuration test and the v3 disconnect in a cross-SDK message contract test. Record any modified wallet build separately from the unchanged control. The [ambient baseline](ambient-baseline.md) covers the four DNS failures for Build A and does not cover the disconnect error. Reports keep both.

### Pinned stable pairing observation

One stable run on December 5, 2026 in `reports/kukai-lifecycle-oDogDt` had two passes and one failure. Attempt 3 rejected the first permission as expected, then the next permission request returned `ABORTED_ERROR` with a ready empty P2P descriptor before the runner could open a second wallet pairing link. The trace shows successful Octez relay discovery and Matrix login, followed by a failed startup sync on `beacon-node-6.octez.io` with `net::ERR_NETWORK_CHANGED` right before the empty descriptor. That failure occurred on a new sync after login rather than an older long poll. The locked dApp SDK `4.8.5-ecad` resolves `p2pPeerInfo` to an empty string on a failed P2P connection and aborts the request, and the runner publishes the SDK descriptor as received. The trace matches that code path, while not capturing the SDK exception or the cause of Chromium's network change signal.

One unchanged pinned stable rerun in `reports/kukai-lifecycle-NLSO3A` did not reproduce the empty descriptor. It finished with `3 passed (1.5m)`, zero retries, and final verdict `workflow-passed-with-dapp-errors` with exit `1`. Attempt 1 recorded `net::ERR_NETWORK_CHANGED` on `beacon-node-5.octez.io` in both dApp and wallet sync. All three attempts still recorded the four wallet relay DNS failures and the disconnect TypeError.

## Transfer coverage (#21)

The pinned production build cannot run against Tezbox. Angular `production` loads `environment.prod.ts`, which re-exports mainnet constants. `UriHandlerComponent.handleBeaconMessage` rejects permission or operation requests whose network name differs from the configured network, and `OperationService` sends requests to configured mainnet RPC URLs rather than the incoming permission RPC URL. No transfer or approval ran against mainnet.

### Local Tezbox source variant

The local Tezbox variant does not qualify the pinned Kukai build. With Node `24.22.1`, Node `22.23.4`, Docker, and the pinned Tezbox image from [the README](../README.md), build and run the variant sequentially:

```sh
node scripts/kukai-artifact.mjs --tezbox --prepare
node scripts/kukai-artifact.mjs --tezbox
xvfb-run -a npm run kukai:tezbox -- --lane stable
xvfb-run -a npm run kukai:tezbox -- --lane candidate
```

The variant compiles the custom network name and `http://127.0.0.1:18732/kukai` RPC into the wallet. Its build-time overlay checks chain ID and genesis before showing a permission or transfer approval and stops upstream HTTP injection retries. No runtime RPC rewrite occurs. The runner gateway binds only to loopback, opens for one wallet injection right before approval, and cannot rearm. The Kukai injection must carry the wallet server browser `Origin`, so calling the wallet RPC path from the dApp cannot consume the injection slot. The limited local indexer adapter returns RPC-backed account balances and empty contract, token, and activity lists. Activity and tokens are outside test scope, and the transfer oracle does not call the adapter.

The variant writes its own manifest to `.artifacts/kukai-tezbox/artifact.json`, or to `KUKAI_TEZBOX_ARTIFACT_ROOT` when set. That manifest records the pinned source commit, hashes of build inputs and output files, and a timestamp-free output-tree hash. The runner verifies the same manifest before and after the run and saves it inside the private report under `reports/kukai-tezbox-transfer-*`. Neither the production manifest nor its lifecycle results change. Both runner and wallet prove chain `NetXtJqPyJGB6Pc` and genesis `BL7aN4FRNydwCVRo4KB16FibBmu6LdzuTC4hxGqyziCVRhkdFBp` before approval. Each run starts a fresh Tezbox chain and imports a disposable HD account funded only on that chain.

The transfer verdict separates rejection and applied transfer outcomes from wallet, dApp, and RPC health. A transfer can apply while health findings still force exit `1`. Reports set distribution to `tezbox-source-variant` and `qualifiesPinned: false`.

Three earlier stable bring-up runs stopped at Open Wallet with zero injections. First the local contracts endpoint was missing. Next the wallet kept scanning derived HD accounts because Tezbox can return `{"balance":"0","counter":"2","revealed":false}` for an unused address. The adapter now reports an account as used only when its balance is positive or the chain reports its key as revealed. No extra Kukai patch was needed.

Stable passed onboarding and completed the transfer test on December 5, 2026 in `reports/kukai-tezbox-transfer-Jtt9RY` with `1 passed (55.3s)` and zero retries. Permission and both transfer requests produced all 12 expected chain and genesis observations. Rejection returned `ABORTED_ERROR` with zero injections and no recipient balance change. One wallet injection returned HTTP 200, and operation `opJ47BotSMcdgibmxW8KZCWyUo2DhMNZGBdbJVDac6GoKC1Qoqs` at level 11 applied a reveal and a transfer from `tz1i2dRJyLDQQZDpb5FKL88jkYvnUqXKdEBf` to `tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6`. The recipient balance rose from 50,000,000,000 to 50,000,100,000 mutez. The evidence secret scan passed.

Stable reported `transferStatus: applied` and exited `1` with `workflow-passed-with-health-findings`. dApp health was clean. Wallet and RPC health recorded failures from the local indexer's unsupported SignalR endpoint `/kukai/indexer/ws/negotiate`, and wallet health also recorded the four retired relay DNS failures. Zero findings were unattributed.

Candidate passed onboarding, connected, and completed the same rejection control with zero injections and no recipient balance change. The next transfer request produced both dApp network proof responses and neither wallet proof response. The runner timed out after 60 seconds waiting for a proof before approval and did not arm the injection gate or resubmit. That run in `reports/kukai-tezbox-transfer-1Vl5wa` exited `1` with `1 failed`, 1.8 minutes duration, zero retries, and `transferStatus: not-proven`. dApp health was clean, wallet and RPC reported the same SignalR and relay DNS finding classes as stable, zero findings were unattributed, and the evidence secret scan passed. That run saved no browser trace, so it did not establish why the wallet proof never arrived. The retained gateway log confirmed zero wallet chain ID or genesis requests for that transfer, ruling out a missed browser response assertion.

At that point, the runner waited for the dApp rejection without waiting for Kukai to clear the rejected operation. Kukai sends the rejection before clearing `externalRequest` and drops any new Beacon request while that state remains set. Closing the dialog alone does not confirm cleared state. The runner now waits for Kukai to unmount `app-operations`, which stays mounted only while `externalRequest` is set, before sending the next request. It also saves a private trace from after onboarding through the network proof and stops before entering the password.

The candidate diagnostic run with that wait in `reports/kukai-tezbox-transfer-EQWhah` still exited `1` with `1 failed` after 60 seconds and zero injections. The old operation component had unmounted before the next request. Both dApp proofs returned HTTP 200, and the dApp displayed `rate limit reached` with no Matrix send or wallet proof RPC following. The locked Beacon candidate enforces two requests per five seconds before transport dispatch, and the runner sent permission, a rejected transfer, and an approved transfer inside that window. The runner now uses the Beacon request pacer, counting from request completion, before sending the third request. Neither the SDK nor the wallet build changed, and no retry, resubmission, or proof timeout extension was added.

After pacing, candidate in `reports/kukai-tezbox-transfer-WWOGE1` printed `1 passed (1.0m)`. All 12 network proofs passed. Rejection returned `ABORTED_ERROR` with zero injections and no balance change. One wallet POST returned HTTP 200, and operation `oodRJvuiJ3EgU6z8pvtiTyfgVVCWz39AxjjkUjws1VhH6Rz5xz5` applied at level 12 from `tz1TribV9kEqB4s6gyhduFhhx3bWf11riJqh` to `tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6`. The recipient balance rose from 50,000,000,000 to 50,000,100,000 mutez. The run exited `1` with `workflow-passed-with-health-findings` and `transferStatus: applied`. dApp health was clean, wallet relay DNS and local SignalR findings remained, zero findings were unattributed, and the evidence secret scan passed.

The stable rerun in `reports/kukai-tezbox-transfer-YYHXIt` also printed `1 passed (1.0m)` and exited `1` with `workflow-passed-with-health-findings` and `transferStatus: applied`. All 12 network proofs passed. Rejection injected nothing and left the balance unchanged. One wallet POST returned HTTP 200, and operation `opLFZvKYQBqUFn7HttuANmLYsxmnezmNmRgNaFmK54nLvdgbmEE` applied at level 12 from `tz1fKMnBGqBHAMopk8J2CspdZJnja3wy9idL` to the same recipient, whose balance rose from 50,000,000,000 to 50,000,100,000 mutez. dApp health was clean, the same wallet and RPC finding categories remained, zero findings were unattributed, and the evidence secret scan passed. Both paced runs used zero retries and verified the same variant manifest before and after.

Shadownet stays blocked by lifecycle health and the lack of a dedicated funded test signer. Never fund or use the public fixture for live transfers.

## Hosted compatibility smoke (#16)

```sh
xvfb-run -a npm run kukai:hosted -- --lane stable
xvfb-run -a npm run kukai:hosted -- --lane candidate
```

This command observes `https://wallet.kukai.app` once per run with zero retries, a fresh profile, and a disposable unfunded HD account. It writes only to `reports/kukai-hosted-lifecycle-*`, keeping pinned lifecycle reports under `reports/kukai-lifecycle-*`. The report records the origin, observation time, and same-origin document, script, and stylesheet paths and SHA-256 values when available. Unknown SDK metadata is not inferred from the selected dApp graph. Keep raw reports private.

On December 5, 2026, both graphs completed permission rejection and recovery, exact signing and rejection, and disconnect on Chromium `156.0.8078.4`. Stable at `09:03:47Z` and candidate at `09:04:31Z` each finished with one pass, zero retries, and clean wallet and dApp health. Both observations captured `main.13b696c8e48f9d25.js` with SHA-256 `d1854c575ede47663f95df9646d613bef0434fa8378c0b75233b1b4df7572da5`, while the embedded SDK version was not observable. That result is compatibility evidence for the observed hosted deployment, not pinned wallet or transfer qualification.
