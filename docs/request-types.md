# Temple request types

`temple:requests` sends Temple three Beacon requests that need no chain and no funds, through the same pinned graph, wallet archive and browser as the lifecycle:

1. A RAW sign request for fixed bytes (`src/request-payloads.ts`).
2. An OPERATION sign request for a forged transfer with the `03` watermark. Its branch is the genesis block hash, so the bytes can never be injected.
3. An operation request from Taquito's wallet API, which the driver rejects in Temple.

```sh
xvfb-run -a npm run temple:requests -- --lane stable
xvfb-run -a npm run temple:requests -- --lane candidate
```

Each signature is checked against the requested bytes. A returned operation hash fails the run, because the public fixture account must never submit anything. The run records the raw error object the dApp receives, as well as the normalized one, so a changed error class stays visible.

## Statuses

`workflow-passed` needs all three requests with their expected outcome, clean dApp and wallet health, no unattributed findings, and both signatures over the requested bytes. A signature over other bytes gives `workflow-passed-with-contract-findings`. Health findings take precedence, as in the lifecycle. Every status except `workflow-passed` exits nonzero.

## Results on 2026-11-30

These runs used a cloud container whose proxy blocks most public services, including the eight Beacon relays and Temple's backends. Both lanes therefore end as `workflow-passed-with-dapp-errors`. The protocol results match on both lanes:

| Request | stable (4.8.5-ecad, 25.1.3) | candidate (4.9.0-ecad-rc.1, 25.2.0-rc1) |
| --- | --- | --- |
| RAW sign | approved; signature does not cover the requested bytes | same |
| OPERATION sign | approved; signature verifies | same |
| Rejected operation | `ABORTED_ERROR`, nothing broadcast | same |
| Error object the dApp receives | plain object with `errorType` | `Error` subclass named `AbortedBeaconError`, same `errorType` |

Temple 2.0.34 does not sign RAW payloads as requested. Its `generateRawPayloadBytes` hex-encodes the payload twice and prefixes `0501` and the decimal length as text. `lib/temple-raw.ts` reproduces those bytes, and the captured signature verifies against them. The same code is on Temple's main branch at `260d3d2`. This is a wallet finding, not an SDK regression.

The candidate's typed error keeps `errorType`, so code that checks it still works. Code that uses `instanceof Error` to tell Beacon errors from other errors, or serializes the error, sees a different value.

Neither lane returned `signingType` in the sign response. The lifecycle records the same for MICHELINE.

## Not covered

Batch, origination, contract calls, delegation and failing contracts need a funded account on a chain. They belong on Tezbox. Tezbox did not start in this container because the Octez node needs IPv6, which its kernel lacks. Run those on a machine where `temple:transfer` works.
