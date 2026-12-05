# Kukai artifact reproducibility

Kukai is pinned **by source only**. `npm run kukai:acquire` builds commit
`1b79adc438dd4b54f1526c489fcd154e1302f802` with Node 22.23.4.
`npm run kukai:verify` checks the built files against that machine's
preparation manifest; the manifest hash identifies that preparation, not a
canonical cross-machine build.

On December 5, 2026 (Ubuntu Linux x86-64), two clean acquisitions into separate
`KUKAI_ARTIFACT_ROOT` directories each produced 356 files. Comparing each path,
byte count, and SHA-256 in the two manifests found 354 identical files. The
remaining differences were:

| Output | Build A | Build B |
| --- | --- | --- |
| `dist/index.html` | References `runtime.93438d3b89363c0e.js` | References `runtime.4970a01eb788019a.js` |
| Webpack runtime | `dist/runtime.93438d3b89363c0e.js` | `dist/runtime.4970a01eb788019a.js` |

The runtime bytes differed as well as the filenames. Hashing only the ordered
`files` array as compact JSON, excluding the preparation timestamp and other
manifest metadata, produced
`56b4024078ea4aa791ee56f82fa4c8648974bcf9e1bf6c8925dd5de3e2e41bf9`
for A and
`657768c32d6d228e00d0a4f427775f6e72d7349b6287338ce927773f93d4f042`
for B. Neither hash is used as a canonical pin.

## Pinned lifecycle health (#15)

On December 5, 2026, the same verified Build A was used with stable and
candidate dApp graphs (Chromium 156.0.8078.4). Each graph completed three full
lifecycle attempts with no skips or retries, including the exact independent
signature and changed-payload checks. Both batches exited 1 with
`workflow-passed-with-wallet-findings`: the dApp was clean, but every attempt
had the same nine wallet findings. Keep this coverage diagnostic.

- **Attributed: wallet startup discovers retired relay endpoints.** Each attempt
  got `net::ERR_NAME_NOT_RESOLVED` and a corresponding console error for
  `https://beacon-node-1.beacon-server-{1,2,3,4}.papers.tech/_synapse/client/beacon/info`.
  Kukai's `UriHandlerComponent.connectApp` supplies only an Octez
  `EUROPE_WEST` override. Embedded Beacon Matrix transport 4.8.0
  (`P2PCommunicationClient`) merges that override into its defaults and probes
  the four remaining regions during fresh startup. Independent host lookups
  also failed for those four names; an Octez control resolved and the browser
  traces showed successful Octez logins and syncs.
- **Attributed, fix unresolved: Beacon v3 disconnect envelope.** In all six traces,
  `TypeError: Cannot read properties of undefined (reading 'type')` occurred
  391–511 ms after the API disconnect action. The built wallet's stack is
  `main.7b183eb9632f11ed.js:1:1262632` (through `handleResponse` at
  `:1:1263261`), which is the embedded wallet SDK 4.8.0
  `WalletClient.connect` branch reading `typedMessage.message.type` for v3.
  Both dApp graphs' `Client.sendDisconnectToPeer` serialize `peer.version`
  with a top-level `type` and no nested `message`. A separate instrumented
  stable-lane run with the same wallet bytes paused in that handler and inspected
  only three fields of the decrypted message:
  `{"version":"3","type":"disconnect","hasMessage":false}`. The handler then
  reported the same TypeError. The candidate trace was not instrumented. The
  error is not evidence that local account clearing or the exact signature failed.

The owners should first reproduce the retired-region probe in a matrix
configuration test and the version-3 disconnect in a cross-SDK message contract
test. Any modified wallet build must be recorded separately from the unchanged
control. The [ambient baseline](ambient-baseline.md) covers the four DNS failures
for Build A. It does not cover the disconnect error. The reports retain both.

### Pinned stable pairing observation

One stable run on December 5, 2026 (`reports/kukai-lifecycle-oDogDt`) had two
passes and one failure. Attempt 3 rejected the first permission as expected,
but the next permission request returned `ABORTED_ERROR` with a ready, empty
P2P descriptor before the harness could open a second wallet pairing link.
The trace shows a successful Octez relay discovery and Matrix login, then a
failed startup sync on `beacon-node-6.octez.io` with
`net::ERR_NETWORK_CHANGED` just before that empty descriptor. This was a new
sync after login, not just the older failed long poll. The locked dApp SDK
(`4.8.5-ecad`) resolves `p2pPeerInfo` to an empty string on failed P2P
connection and aborts the request; the harness publishes the SDK descriptor
as received. The trace is consistent with that path, but does not capture the
SDK exception or establish why Chromium reported a network change.

One unchanged pinned stable rerun (`reports/kukai-lifecycle-NLSO3A`) did not
reproduce the empty descriptor: `3 passed (1.5m)`, no retries, final verdict
`workflow-passed-with-dapp-errors`, exit 1. Attempt 1 recorded
`net::ERR_NETWORK_CHANGED` on `beacon-node-5.octez.io` in both dApp and wallet
sync. All three attempts still recorded the four wallet relay DNS failures
and the disconnect TypeError.

## Transfer coverage (#21)

The pinned production build cannot be used as a Tezbox wallet. Angular
`production` loads `environment.prod.ts`, which re-exports the mainnet
constants. `UriHandlerComponent.handleBeaconMessage` rejects permission or
operation requests whose network name differs from that configured network,
and `OperationService` uses configured mainnet RPC URLs, not the incoming
permission's RPC URL. No transfer or approval was attempted against mainnet.

### Local Tezbox source variant (does not qualify the pin)

With Node 24.22.1, the Kukai build Node from above, Docker and the pinned
Tezbox image from the README:

```sh
node scripts/kukai-artifact.mjs --tezbox --prepare
node scripts/kukai-artifact.mjs --tezbox
xvfb-run -a npm run kukai:tezbox -- --lane stable
xvfb-run -a npm run kukai:tezbox -- --lane candidate
```

Run these lanes serially. The variant compiles the custom network name and
`http://127.0.0.1:18732/kukai` RPC into the wallet. The build-time overlay
also checks chain ID and genesis before showing a permission or transfer
approval, and stops the upstream wallet's HTTP retry logic for injection.
There is no runtime RPC rewrite. The harness gateway binds only to loopback,
opens for one wallet injection immediately before approval, and cannot rearm.
The Kukai injection must carry the wallet server's browser `Origin`; using
the wallet's RPC path from the dApp cannot consume the slot.
The variant's limited local indexer adapter supplies RPC-backed account
balances and empty contract, token, and activity lists; activity and tokens
are not under test. The transfer oracle does not use the adapter.

The variant has its own manifest in `.artifacts/kukai-tezbox/artifact.json`
(or `KUKAI_TEZBOX_ARTIFACT_ROOT`). It records the pinned source commit, the
hashes of the actual build inputs and output files, and a timestamp-free
output-tree hash. The runner checks the same manifest before and after the
run and saves it with the private report under `reports/kukai-tezbox-transfer-*`.
Neither the unchanged production manifest nor its lifecycle results are
updated. Both harness and wallet prove chain `NetXtJqPyJGB6Pc` and genesis
`BL7aN4FRNydwCVRo4KB16FibBmu6LdzuTC4hxGqyziCVRhkdFBp` before approval. Each
invocation starts a fresh owned Tezbox chain and imports a new disposable HD
account, funded only on that chain.

The transfer verdict records the rejection and applied transfer separately
from wallet, dApp, and RPC health. A transfer can apply even if health findings
keep the command nonzero. Reports label the distribution
`tezbox-source-variant` and set `qualifiesPinned: false`.

Three earlier stable bring-up runs stopped at **Open Wallet** with no
injections. First the local contracts endpoint was missing, then the wallet
kept scanning derived HD accounts because Tezbox can return
`{"balance":"0","counter":"2","revealed":false}` for an unused address.
The adapter now reports an account as used only if its balance is positive
or the chain reports that its key is revealed; no additional Kukai patch was
needed.

Stable passed onboarding and completed the transfer test on December 5, 2026
(`reports/kukai-tezbox-transfer-Jtt9RY`; `1 passed (55.3s)`, zero retries).
The permission and both transfer requests had all 12 expected chain/genesis
observations. Rejection returned `ABORTED_ERROR` with zero injections and an
unchanged recipient balance. The only wallet injection returned HTTP 200;
operation `opJ47BotSMcdgibmxW8KZCWyUo2DhMNZGBdbJVDac6GoKC1Qoqs` at
level 11 applied a reveal and a transfer from
`tz1i2dRJyLDQQZDpb5FKL88jkYvnUqXKdEBf` to
`tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6`. The recipient balance rose from
50,000,000,000 to 50,000,100,000 mutez. The evidence secret scan passed.

Stable reported `transferStatus: applied` but exited 1 with
`workflow-passed-with-health-findings`. dApp health was clean. Wallet and
RPC health retained failures from the local indexer's unsupported SignalR
negotiation endpoint (`/kukai/indexer/ws/negotiate`); wallet health also
retained the four retired relay DNS failures. No findings were unattributed.

Candidate passed onboarding, connected, and completed the same rejection
control with no injection or recipient balance change. The subsequent
transfer request produced both dApp network proof responses but neither
wallet proof response. The runner timed out after 60 seconds waiting for a
proof, before approval, and did not arm the injection gate or resubmit.
The result (`reports/kukai-tezbox-transfer-1Vl5wa`) was `1 failed`
(1.8 min for the test), zero retries, exit 1, and
`transferStatus: not-proven`. dApp health was clean; the wallet and RPC
reported the same categories of SignalR and relay DNS findings as stable.
No findings were unattributed and the evidence secret scan passed. The
original run did not save a browser trace, so it does not establish why
the wallet proof did not arrive. The retained gateway log confirms there
were no wallet chain ID or genesis requests for that transfer; this was
not just a missed browser response assertion.

The harness was waiting for the dApp's rejection but not for Kukai to
finish clearing the rejected operation. Kukai sends the rejection before
clearing `externalRequest`, and drops a new Beacon request if that state
is still set. Closing the dialog alone does not establish that the state
is clear. The runner now waits for Kukai to remove `app-operations`,
which is mounted only while `externalRequest` is set, before sending the
next request. The runner saves a private trace from after onboarding through
the network proof, stopping before the password is entered.

The candidate diagnostic run with that synchronization
(`reports/kukai-tezbox-transfer-EQWhah`; `1 failed`, exit 1) still timed out
after 60 seconds with no injection. The old operation component was gone
before the next request. Both dApp proofs returned HTTP 200, but the dApp
displayed `rate limit reached` and no Matrix send or wallet proof RPC
followed. The locked Beacon candidate enforces two requests per five seconds
before transport dispatch. The harness asked for permission, a rejected
transfer, and an approved transfer inside that window. The runner now uses
the existing Beacon request pacer, counting from request completion, before
sending the third request. No SDK or wallet build was changed, and no retry,
resubmission, or proof timeout extension was added.

After pacing, candidate (`reports/kukai-tezbox-transfer-WWOGE1`) printed
`1 passed (1.0m)`. All 12 network proofs passed. Rejection returned
`ABORTED_ERROR`, with no injection or balance change. One wallet POST
returned HTTP 200, and operation
`oodRJvuiJ3EgU6z8pvtiTyfgVVCWz39AxjjkUjws1VhH6Rz5xz5` applied at level 12
from `tz1TribV9kEqB4s6gyhduFhhx3bWf11riJqh` to
`tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6`. The recipient balance rose from
50,000,000,000 to 50,000,100,000 mutez. The exit was 1
(`workflow-passed-with-health-findings`, `transferStatus: applied`).
dApp health was clean; the wallet relay DNS and local SignalR findings
remained, with none unattributed. The evidence secret scan passed.

The stable rerun (`reports/kukai-tezbox-transfer-YYHXIt`) also printed
`1 passed (1.0m)` and exited 1 with
`workflow-passed-with-health-findings` and `transferStatus: applied`.
All 12 network proofs passed. Rejection injected nothing and left the
balance unchanged. One wallet POST returned HTTP 200, and operation
`opLFZvKYQBqUFn7HttuANmLYsxmnezmNmRgNaFmK54nLvdgbmEE` applied at level 12
from `tz1fKMnBGqBHAMopk8J2CspdZJnja3wy9idL` to the same recipient, whose
balance rose from 50,000,000,000 to 50,000,100,000 mutez. dApp health was
clean; the same wallet and RPC finding categories remained, with none
unattributed. The evidence secret scan passed. Both paced runs used zero
retries and verified the same variant manifest before and after.

Shadownet is blocked by lifecycle health and the absence of a dedicated funded
test signer. The public fixture must not be funded or used for live transfers.

## Hosted compatibility smoke (#16)

```sh
xvfb-run -a npm run kukai:hosted -- --lane stable
xvfb-run -a npm run kukai:hosted -- --lane candidate
```

This observes `https://wallet.kukai.app` once per command with zero retries, a
fresh profile, and a new disposable, unfunded HD account. It writes only to
`reports/kukai-hosted-lifecycle-*`; pinned lifecycle reports remain under
`reports/kukai-lifecycle-*`. The report records the origin, observation time,
and same-origin document, script and stylesheet paths and SHA-256 values when
available. Unknown SDK metadata is not inferred from the selected dApp graph.
Keep raw reports private.

On December 5, 2026, both graphs completed the permission rejection and
recovery, exact signing and rejection, and disconnect workflow on Chromium
156.0.8078.4. Stable (09:03:47Z) and candidate (09:04:31Z) each had one pass,
zero retries and clean wallet and dApp health. Both observations captured
`main.13b696c8e48f9d25.js` with SHA-256
`d1854c575ede47663f95df9646d613bef0434fa8378c0b75233b1b4df7572da5`; the embedded
SDK version was not observable. This is compatibility evidence for the
observed hosted deployment, not pinned wallet or transfer qualification.
