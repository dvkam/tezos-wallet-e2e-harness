# Temple request types

`temple:requests` sends Temple three Beacon requests that need no chain and no funds, using the same pinned dependency graph, wallet archive, and browser as the lifecycle runner:

1. A RAW sign request for fixed bytes from `src/request-payloads.ts`.
2. An OPERATION sign request for a forged transfer with the `03` watermark and the genesis block hash as its branch, so the bytes can never be injected.
3. An operation request from Taquito's wallet API, which the driver rejects in Temple.

```sh
xvfb-run -a npm run temple:requests -- --lane stable
xvfb-run -a npm run temple:requests -- --lane candidate
```

The runner checks each signature against the requested bytes. Any returned operation hash fails the run because the public fixture account must never submit an operation. The report records both the raw error object the dApp receives and the normalized error so error-class changes stay visible.

## Statuses

`workflow-passed` requires all three requests to finish with their expected outcome, clean dApp and wallet health, zero unattributed findings, and both signatures verified over the requested bytes. A signature over different bytes produces `workflow-passed-with-contract-findings`. Health findings take precedence, matching the lifecycle verdict. Every status other than `workflow-passed` exits nonzero.

## Historical results on 2026-11-30

These runs ran on 2026-11-30 in a cloud container whose proxy blocked most public services, including the eight Beacon relays and Temple's backends. Both lanes therefore ended as `workflow-passed-with-dapp-errors`. The protocol results matched on both lanes:

| Request | `stable`: `4.8.5-ecad`, `25.1.3` | `candidate`: `4.9.0-ecad-beta.0`, `25.2.0-rc1` |
| --- | --- | --- |
| RAW sign | Approved, signature does not cover the requested bytes | Same |
| OPERATION sign | Approved, signature verifies | Same |
| Rejected operation | `ABORTED_ERROR`, nothing broadcast | Same |
| Error object received by dApp | Plain object with `errorType` | `Error` subclass named `AbortedBeaconError` with the same `errorType` |

Temple `2.0.34` does not sign RAW payloads as requested. Its `generateRawPayloadBytes` function hex-encodes the payload twice and prefixes `0501` and the decimal length as text. `lib/temple-raw.ts` reproduces those bytes, and the captured signature verifies against them. Temple's main branch at commit `260d3d2` has the same code, so this is a wallet finding rather than an SDK regression.

The candidate typed error keeps `errorType`, so code checking `errorType` continues to work. Code that checks `instanceof Error` or serializes the error observes a different value.

Neither lane returned `signingType` in the sign response. The lifecycle runner records the same omission for MICHELINE payloads.

## Not covered

Batch operations, origination, contract calls, delegation, and failing contracts require a funded account on a chain. Those belong on Tezbox. Tezbox did not start in that 2026-11-30 container because the Octez node requires IPv6, which the container kernel lacked. Run chain-backed tests on a host where `temple:transfer` works.
