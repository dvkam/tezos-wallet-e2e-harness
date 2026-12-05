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

## Transfer coverage (#21)

The pinned production build cannot be used as a Tezbox wallet. Angular
`production` loads `environment.prod.ts`, which re-exports the mainnet
constants. `UriHandlerComponent.handleBeaconMessage` rejects permission or
operation requests whose network name differs from that configured network,
and `OperationService` uses configured mainnet RPC URLs, not the incoming
permission's RPC URL. Renaming the test chain to mainnet or intercepting its URLs
would not prove that the wallet chose Tezbox. A separate, explicitly configured
and hashed custom-network distribution is needed before wiring the shared
transfer oracle. No transfer or approval was attempted against mainnet.
The pinned Tezbox image did start successfully on the test host: the harness's
read-only startup check returned chain ID `NetXtJqPyJGB6Pc` and genesis
`BL7aN4FRNydwCVRo4KB16FibBmu6LdzuTC4hxGqyziCVRhkdFBp`. The blocker is wallet
network support, not Tezbox availability.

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
