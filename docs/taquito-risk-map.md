# Taquito risk map: v25.2.0 to d2cba65d

This page lists what changed in `ecadlabs/taquito` between tag `v25.2.0` and commit `d2cba65d6618bda6990e5e35ab986470840b53e5`, what an application can observe, and which case in the chain suite ([SDK chain suite](sdk-chain.md)) catches a regression.

The range holds 143 non-merge commits. 49 change shipped code, 11 change only comments in shipped source, 48 change only tests, 21 only docs, and 14 only CI or tooling. The appendix lists all of them. Only the 49 code commits can change what an application sees.

`main` still reports version `25.2.0`. An application cannot tell a `main` build from the published `25.2.0` by version alone. The `remote` lane identifies the build by commit and tarball digest.

Kinds used below:

- **breaking**: an input that worked before now fails, or a value an application reads has changed. Needs a release note.
- **fix**: wrong behaviour corrected. Applications that relied on the wrong behaviour see a change.
- **additive**: new option or method. Existing calls behave as before.
- **internal**: performance or structure. Results are meant to stay the same, but requests on the wire can differ.

## `@taquito/taquito`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `6ff0c9fe` `8b5c9bd9` `f57eb987` | `config.maxFeeMutez`. Taquito decodes the unsigned bytes before each signature and compares every fee with the limit. | With the option set: `FeeLimitExceededError` above the limit, `InvalidFeeLimitError` for a limit that is not a nonnegative safe integer, `InvalidEstimateValueError` for a manager operation without a decimal fee, and a refusal to sign bytes the local forger cannot decode. Unset: no change. | additive | `fee.max-fee-mutez` |
| `6ff0c9fe` `f57eb987` | Fee parameters read from `mempool/filter` are validated field by field. Negative, fractional, unsafe or malformed values fall back to the default for that field. A ratio must have exactly two naturals and a nonzero denominator. | A node or proxy that returns odd filter values no longer produces negative or `NaN` fees. An estimate can change if the node returned a ratio with more than two entries or a non-integer part. | fix | `estimate.mempool-filter` |
| `f57eb987` | `LegacyWalletProvider.sign` with watermark `03`, `prepare.toPreapply` and detached contract signing go through the same fee check. | Same errors as above when `maxFeeMutez` is set. | additive | `fee.max-fee-mutez` |
| `ba34576d` `7e0acc2c` `3d514eb7` `138cd9de` `79c3cfd3` `4c875d1d` | `contract.at()` and `wallet.at()` cache code, entrypoints and parsed schemas per read provider, RPC client and address for `head` reads. Storage is read fresh on every hit. New `config.cacheContractDefinitions` (default `true`) and `Tezos.clearContractCache()`. Script and entrypoints are cloned for each caller. | A second `.at()` requests `/storage` instead of `/script` and `/entrypoints`. Code changed by a protocol migration stays stale until the cache is cleared. `ContractAbstraction` takes one more constructor argument. | internal, additive | `contract.cache`, `rpc.wire-paths` |
| `45be0b57` `16732179` `9f3c1dc9` `0ff8c474` `baa31203` | Wallet API confirmations check that the head descends from the inclusion block, search for re-inclusion after a reorg, scan every missed block and retry 404 answers from a lagging node. | `OperationReorgError` where a stale confirmation used to resolve. `currentConfirmation` can go down after a reorg. Extra block reads while a head is missed. | fix | `confirmation.wallet-api`, `node.outage-during-confirmation`. A real reorg is not reproduced on one Tezbox node. |
| `709f0e94` | Contract API confirmation reads a block summary (`/hash`, `/header/shell`, `/operation_hashes`) instead of whole blocks. `RpcReadAdapter` reads `/counter`, `/script` and `/header/shell` when the RPC client has those methods. Estimation reuses the constants read during preparation. | Different RPC paths and fewer bytes. A proxy with a path allowlist, a mock RPC or a custom `TzReadProvider` sees new requests. The protected `Operation._includedInBlock` can hold a `BlockConfirmationSummary`. | internal | `rpc.wire-paths`, `confirmation.contract-api` |
| `709f0e94` with `ba34576d` `7e0acc2c` | `contract.at()` reads the script from `/context/contracts/<address>/script`. That endpoint returns the script as stored. `/context/contracts/<address>`, used before, returns the readable form. | `ContractAbstraction.script` changes form. Measured on a first `contract.at()`: `script.storage` has pairs nested as stored instead of combed and an address as optimized bytes (`{"bytes":"0000..."}`) instead of `{"string":"tz1..."}`. For one of two test contracts `script.code` differs too. On a cache hit `script.storage` is the readable form again, so two `at()` calls on one toolkit return different forms. With `getScript` hidden on the RPC client the readable form comes back. `contract.storage()` decodes to the same values on both lanes. Neither the commit, the pull request title nor the changelog mentions it. | not announced. Treated as a regression until upstream says it is intended. | `contract.cache`, `ticket.mint-transfer` |
| `9add5299` | Preparation and estimation start independent head reads together. | Request order changes. With several failing reads the error of the earliest read in the old order is still reported. | internal | `rpc.wire-paths`, `rpc.fault.5xx` |
| `8eae79c9` | The default packer is `MichelCodecPacker`. It was `RpcPacker`. | Big map key lookups no longer call `helpers/scripts/pack_data`. A value the local packer rejects or packs differently from the node changes the lookup. `Tezos.setPackerProvider(Tezos.getFactory(RpcPacker)())` restores the old path. | breaking (default changed) | `bigmap.read-write`, `offline.pack-vs-node` |
| `2d6173a6` | Exports the `BlockConfirmationSummary` type. | Type only. | additive | typecheck stage |
| `47370312` `bb1c1fdd` `96e0c18a` `0b37f564` `afde4061` | Formatting and comments. | Nothing. | none | none needed |

## `@taquito/rpc`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `798efada` | `RpcClient.traceCode` for `helpers/scripts/trace_code`. Optional on `RpcClientInterface`. `RpcClientCache` forwards it and throws `UnsupportedActionError` when the wrapped client lacks it. | New method. A failing script rejects with `HttpResponseError`. | additive | `rpc.trace-code` |
| `0c93ba07` `e39f7211` | `getSaplingDiffById` and `getSaplingDiffByContract` take `{ offsetCommitment, offsetNullifier }`. Offsets outside 0 to 4294967295 throw `ParameterValidationError` before any request. `RpcClientCache` rejects nonzero offsets with `UnsupportedActionError` unless the wrapped client sets `supportsSaplingDiffOffsets`. | New argument. A subclass that overrides either method reports `supportsSaplingDiffOffsets` as `false`. | additive | `rpc.constants` checks the validation. Reading a real Sapling state is not covered. |
| `de0075e2` | `ConstantsResponse.zk_rollup_enable` is typed `boolean`. | Type only. Code that compares the flag with `1` no longer compiles. | breaking (types) | typecheck stage, `rpc.constants` |
| `709f0e94` | New `getCounter`, `getBlockHeaderShell` and `getOperationHashes`, optional on the interface and cached by `RpcClientCache`. | New methods and new request paths, see `@taquito/taquito`. | additive | `rpc.wire-paths` |
| `80619621` | `RpcClientCache` keeps at most 10,000 entries and no longer holds the process open with its timers. | A Node.js script exits without waiting for cache timers. The oldest entry is dropped at the limit. | fix | not covered |

## `@taquito/http-utils`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `281f4c05` | `trace_code` is retried like `run_code` after transport errors and HTTP 502 to 504. | One more request after a gateway error. | additive | `rpc.trace-code`, for one HTTP 503 |
| `4a85226a` `10a4c6df` `0ce7d567` | Opt-in retry of HTTP 500 when the body is not a Tezos protocol error: `new HttpBackend(timeout, { retryTransient500: true })` or `TAQUITO_HTTP_RETRY_TRANSIENT_500`. Never for `/injection/operation`. New export `isTransientHttp500Body`. | Off by default. With the option, a proxy error page is retried and a protocol error is not. | additive | `rpc.fault.5xx` |
| `32ec7d84` | `retryCount` and `retryBaseMs` in `HttpBackendOptions`. Invalid values throw `RangeError`. | Per-instance retry budget. Defaults unchanged. | additive | `rpc.fault.retry-options` |
| `80619621` | Query serialisation accepts objects without a prototype. | A `TypeError` goes away. | fix | not covered |
| `30a85ca7` | Comments. | Nothing. | none | none needed |

## `@taquito/michel-codec`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `3f64468e` | `unpackData` and `unpackDataBytes` stop at 1000 nesting levels with `MichelineParseError`. | Values nested 1001 levels or more, which decoded before on Node.js up to the stack limit, are rejected. Deeper input used to throw `RangeError`. | breaking | `offline.depth-limits` |
| `0b21d7b1` `f5864e63` | Typed pack and unpack reject `Some`, `None`, `Left` and `Right` with the wrong number of arguments with `MichelsonTypeError`. | Malformed data that packed before now throws. | breaking (invalid input only) | `offline.pack-edge` |
| `f7c998cf` `a199916e` | Length prefixes are written in place. A `bytes` literal of 130,000 bytes or more packs instead of throwing `RangeError`. A length above 32 bits throws `RangeError`. | Large values pack. Packed bytes are unchanged. | fix | `offline.pack-edge`, `offline.pack-vs-node` |
| `4ce1c8b3` `80619621` | Hex conversion through lookup tables, one shared `TextDecoder`. | Nothing, if the claim of unchanged output holds. | internal | `offline.hex`, `offline.pack-vs-node` |
| `6fe2dbfe` | Comments. | Nothing. | none | none needed |

## `@taquito/local-forging`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `0815e59e` | Entrypoints named after `Object.prototype` members (`toString`, `constructor`, `valueOf`) forge as named entrypoints. The 31-byte limit counts UTF-8 bytes and also applies to `transfer_ticket`. `OversizedEntryPointError` reports bytes. | Calls to such entrypoints now forge to valid bytes. A name of 31 characters or fewer with non-ASCII characters above 31 bytes is rejected. | fix | `entrypoint.names`, `offline.forge-edge` |
| `74a03baf` | Zarith fields and Michelson `int` are encoded with `bigint`. Zarith input must be a string of decimal digits, otherwise `TypeError`. A Michelson `int` must match `-?[0-9]+`, otherwise `UnexpectedMichelsonValueError`. Decoded values of 10^21 and above are exact. `bignumber.js` is no longer a dependency. | `''`, `'-1'`, `'1.5'`, `' 1'`, numbers and bigints as `fee`, `counter`, `amount` or limits throw instead of forging wrong bytes. Large amounts parse to exact decimals instead of `1e+21`. | breaking | `offline.forge-edge`, `offline.forge-vs-node` |
| `fba2c4d8` `5265cc5b` | Fixed-width fields are range-checked: `slot` unsigned 16-bit, DAL `slot_index` unsigned 8-bit, `level` and `round` nonnegative 32-bit, `period` signed 32-bit. New codec `nonNegativeInt32`. | Out-of-range or non-integer values throw `TypeError` instead of being truncated. Parsing a negative level throws. | breaking (invalid input only) | `offline.forge-edge` for `slot`, `level` and `round` of an attestation. DAL `slot_index`, `period` and parsing are not covered. |
| `3f64468e` | `LocalForger.parse` stops at 1000 nesting levels with `OperationDecodingError`. | Operations whose parameters nest deeper cannot be parsed. With `maxFeeMutez` set they cannot be signed either. | breaking | `offline.depth-limits`, `micheline.depth-onchain` |
| `4ce1c8b3` | `Uint8ArrayConsumer.fromHexString` decodes through `hex2buf`. | Nothing intended. | internal | `offline.hex`, `offline.forge-vs-node` |
| `f9d67861` `10cb954c` | Comments. | Nothing. | none | none needed |

## `@taquito/utils`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `4ce1c8b3` | `hex2buf` and `buf2hex` use lookup tables. | Nothing intended. Error messages are meant to stay the same. | internal | `offline.hex` |

## `@taquito/signer`, `@taquito/core`, `@taquito/remote-signer`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `4b3a4769` | `InMemorySigner` rejects a 64-byte `edsk` whose second half is not the public key of its seed with `InvalidKeyError`. | Such a key used to load, report one account and sign as another. | breaking | `offline.signer-keys` |
| `fe00dd5b` | For BLS keys `SignResult.sig` is the `BLsig` form. It was a generic `sig` encoding of 96 bytes that nothing could decode. | Code that reads `.sig` for tz4 gets a different string. `prefixSig` and `sbytes` are unchanged. | breaking | `signer.tz4` |
| `1a4386bb` `c8008421` | `RemoteSigner` accepts `BLsig` and `mdsig` signatures, adds the `ff03` or `ff04` envelope to `sbytes`, and verifies and caches the public key once. | tz4 and tz5 keys work through a remote signer. `publicKey()` makes one request per signer instead of one per call. | fix | not covered: `@taquito/remote-signer` is not in the lane graph |
| `d6eb6b0e` | Comments. | Nothing. | none | none needed |

## `@taquito/sapling`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `7168c8ab` | Viewer entries carry `position`. The field is required on `SaplingIncomingTransaction` and `SaplingOutgoingTransaction`. | New field at runtime. Code that builds these objects no longer compiles without it, and `toEqual` comparisons fail. | breaking (types) | not covered: `@taquito/sapling` is not in the lane graph |
| `8809944a` | `SaplingTransactionBuilder` works without `saplingSigner` for shielding. Spending without a key throws `SpendingKeyRequiredError`. | New capability. The error replaces a `TypeError`. | additive | not covered: `@taquito/sapling` is not in the lane graph |
| `e03c1919` `165c24a9` | Comments. | Nothing. | none | none needed |

## `@taquito/beacon-wallet`

| Commits | Change | What an application can observe | Kind | Catching case |
| --- | --- | --- | --- | --- |
| `6fdd7543` | `BeaconWallet.sign` sends Micheline payloads (watermark `05`) as a Beacon sign request with `SigningType.MICHELINE`. Raw payloads are still refused, with a new message. | `Tezos.wallet.sign` style flows with watermark `05` reach the wallet instead of throwing `UnsupportedActionError`. | additive | not in this suite: needs a wallet. The Beacon and wallet request-type tests own it. |

## Packages outside the lane graph

| Commits | Package | Change | Kind |
| --- | --- | --- | --- |
| `d7eed2b8` | `@taquito/tezosx` | Alias materialization sends the EVM public key as lowercase hex with a `0x04` prefix. | fix |
| `52164eb5` `e0ece00d` | `@taquito/contracts-library` | Type-only ABI bundles and the `taquito-pull-contracts` command. | additive |

The harness lanes install neither package, so no case covers them.

## Changes the suite does not exercise

A release decision should weigh these as untested, not as passed.

| Area | Commits | Why it is not exercised |
| --- | --- | --- |
| `@taquito/sapling`: note positions, shielding without a spending key, `SpendingKeyRequiredError` | `7168c8ab` `8809944a` | The lane lockfiles do not install `@taquito/sapling`. |
| Sapling diff offsets against a real Sapling state, and their handling in `RpcClientCache` | `0c93ba07` `e39f7211` | No Sapling pool is originated. `rpc.constants` only sees the argument validation and the capability flag. |
| `BeaconWallet.sign` for Micheline payloads | `6fdd7543` | Needs a wallet. Not in this suite. |
| Wallet API after a reorganisation: `OperationReorgError`, re-inclusion search, a lower `currentConfirmation`, 404 retries | `45be0b57` `16732179` `9f3c1dc9` `0ff8c474` `baa31203` | One Tezbox node does not fork. Only confirmations without a reorg run. |
| Contract API backfill of missed heads | `709f0e94` `45be0b57` | No case makes the poller miss a head. |
| `@taquito/remote-signer` with tz4 and tz5 keys, public key caching | `1a4386bb` `c8008421` | Not installed in the lanes. |
| `@taquito/tezosx`, `@taquito/contracts-library` | `d7eed2b8` `52164eb5` | Not installed in the lanes. |
| `RpcClientCache`: entry limit, timers that no longer hold the process, the new cached methods, `traceCode` forwarding | `80619621` `709f0e94` `798efada` | Every case uses a plain `RpcClient`. |
| HTTP: retry of `trace_code` after a transport error or HTTP 502 or 504, `TAQUITO_HTTP_RETRY_TRANSIENT_500`, `retryTransient500` on an injection, query objects without a prototype, the trace `reason` field | `281f4c05` `4a85226a` `80619621` `0ce7d567` | `rpc.fault.*` faults a header read, a simulation and an injection, with the option set through the constructor only. `rpc.trace-code` answers one `trace_code` request with HTTP 503. |
| Local forger: DAL `slot_index`, voting `period`, seed nonce `level`, the `transfer_ticket` entrypoint limit, parsing a negative level | `fba2c4d8` `5265cc5b` `0815e59e` | `offline.forge-edge` covers attestation fields and transaction entrypoints only. |
| Depth limit for shapes other than nested sequences, and for typed unpack | `3f64468e` `0b21d7b1` | `offline.depth-limits` nests sequences. `offline.pack-edge` checks constructor arity on pack, not on unpack. |
| Fee limit on `prepare.toPreapply`, detached contract signatures, counter retries, batches, and bytes that do not decode | `f57eb987` | `fee.max-fee-mutez` sends single transfers through the contract and wallet API. |
| Error precedence when several parallel preparation reads fail | `9add5299` | No case fails two reads at once. |
| Contract cache: 256-entry eviction, concurrent `at()` calls, `wallet.at()`, reads at a past block, a protocol migration | `ba34576d` `3d514eb7` `79c3cfd3` | `contract.cache` calls `contract.at()` at head, one call at a time. |
| Type-level changes: `zk_rollup_enable` as boolean, required `position`, optional methods on `RpcClientInterface` and `TzReadProvider` for custom implementations | `de0075e2` `7168c8ab` `709f0e94` | The typecheck stage compiles the suite. Nothing implements a custom client or asserts these types. |
| Browser and worker builds | all | The suite runs the CommonJS build under Node.js. The changelog says the depth limit does not protect browser workers. |
| The local packer for big map keys of other types than `string` and `pair address nat` | `8eae79c9` | `offline.pack-vs-node` compares 300 random values with the node, but only two key types go through a real big map. |

## Observable changes the upstream changelog does not mention

The `Unreleased` section of `website/src/pages/changelog.mdx` at `d2cba65d` has no entry for these. Each one changed what the suite observed.

| Change | Commits | Pull request |
| --- | --- | --- |
| Default packer is `MichelCodecPacker`; big map key lookups stop calling `pack_data` | `8eae79c9` | #3636 |
| Contract definition cache, `config.cacheContractDefinitions`, `Tezos.clearContractCache()` | `ba34576d` `7e0acc2c` `3d514eb7` `138cd9de` `79c3cfd3` `4c875d1d` | #3635, #3651 |
| `ContractAbstraction.script` in the stored form instead of the readable form | `709f0e94` | #3638 |
| New request paths in preparation and confirmation | `709f0e94` `9add5299` | #3638, #3653 |
| `retryCount`, `retryBaseMs`, `retryTransient500` on `HttpBackend` | `4a85226a` `32ec7d84` | #3642, #3655 |
| `SignResult.sig` equals `prefixSig` for BLS keys | `fe00dd5b` | #3646 |
| Wallet API confirmations after a reorganisation | `45be0b57` `16732179` `9f3c1dc9` `0ff8c474` `baa31203` | not exercised by the suite |
| `RemoteSigner` with tz4 and tz5 keys | `1a4386bb` `c8008421` | not exercised by the suite |

## Intended changes that need release notes

1. Micheline decoding stops at 1000 levels in `unpackData`, `unpackDataBytes` and `LocalForger.parse` (`3f64468e`).
2. The default packer is local (`8eae79c9`).
3. `@taquito/local-forging` rejects non-decimal Zarith input and out-of-range fixed-width integers (`74a03baf`, `fba2c4d8`, `5265cc5b`).
4. The entrypoint limit counts UTF-8 bytes (`0815e59e`).
5. `InMemorySigner` rejects a mismatched 64-byte `edsk` (`4b3a4769`).
6. `SignResult.sig` is `BLsig` for BLS keys (`fe00dd5b`).
7. Typed pack and unpack reject constructors with the wrong argument count (`0b21d7b1`).
8. `zk_rollup_enable` is typed `boolean` and Sapling viewer entries require `position` (`de0075e2`, `7168c8ab`).
9. Confirmation and preparation use different RPC paths (`709f0e94`, `9add5299`, `ba34576d`). Operators of allowlisting proxies need to know.
10. Wallet API confirmations can throw `OperationReorgError` and report a lower `currentConfirmation` after a reorg (`45be0b57`, `9f3c1dc9`, `0ff8c474`).

## Appendix: every commit in the range

Class `code` names the packages whose shipped source changed. `comments` means only comments changed in shipped source.

| Commit | Class | Subject |
| --- | --- | --- |
| `c5158a00` | tests | chore: sync repo after v25.2.0 release |
| `798efada` | code:rpc | feat(rpc): add traceCode for the trace_code helper |
| `281f4c05` | code:http-utils | Retry transient trace_code requests |
| `0c93ba07` | code:rpc | feat(rpc): accept offsets on the Sapling diff methods |
| `7168c8ab` | code:sapling | feat(sapling): return each note position from the transaction viewer |
| `2d3e355c` | docs | Clarify how Sapling note positions fit existing wallet code |
| `8809944a` | code:sapling | feat(sapling): build shielded transactions without a spending key |
| `3ba1d57b` | docs | Place keyless Sapling deposits with the shielding guide |
| `6fdd7543` | code:beacon-wallet | feat(beacon-wallet): sign Micheline data through WalletProvider.sign |
| `5c89a27c` | tests | test(wallet): compare the complete confirmation sequence |
| `7f84f66e` | ci-tooling | ci: typecheck codec tests and Vitest configuration |
| `2cbd8e1b` | ci-tooling | ci: lint the shared test runner configuration |
| `20cce86a` | tests | test(big-map): cover exact page boundaries at a pinned block |
| `c029a854` | tests | test(big-map): align fixture supply with account balances |
| `52c9ad2d` | tests | test(big-map): keep numeric block coverage and avoid repeated page reads |
| `de0075e2` | code:rpc | fix(rpc): type the ZK rollup enable flag as boolean |
| `4489f386` | tests | test(rpc): verify the ZK rollup flag through getConstants |
| `0aec2f51` | docs | Document the boolean ZK rollup flag |
| `f6bf597d` | tests | fix(integration): publish known contracts after successful origination |
| `10193d41` | tests | fix(integration): retain origination causes with the configured TypeScript lib |
| `cdfb4d12` | tests | fix(integration): stage known-contract fixtures before publishing |
| `86329458` | tests | docs(integration): describe known-contract fixture replacement |
| `72985934` | tests | fix(integration): keep fixture reporting concurrent |
| `ec7036fe` | tests | test(taquito): cover detached contract and batch signing across schemes |
| `7de605c5` | tests | test(taquito): keep detached signing schemes in one table |
| `b7cde667` | tests | test(taquito): assert detached contract destination and count |
| `f5864e63` | code:michel-codec | refactor(michel-codec): narrow option data without suppressions |
| `0b21d7b1` | code:michel-codec | fix(michel-codec): validate option and union constructor arguments |
| `4b3a4769` | code:signer | fix(signer): reject an edsk whose public half does not match its seed |
| `1b33fa8e` | tests | test(wallet): remove the extra blank line in the operation spec |
| `378cc02c` | docs | docs(rpc): move the ZK rollup flag note to the changelog |
| `ee4c8f19` | docs | docs: list the tooling typecheck and lint commands |
| `13f958d5` | ci-tooling | test(rpc): typecheck the trace_code spec |
| `f34bfac9` | docs | docs: add RpcClient.traceCode to the changelog |
| `0fb6ef0d` | tests | fix(integration): drop unused known-contract workflow outputs |
| `5e1a338e` | tests | chore(integration): explain the aggregate error and ignore staging directories |
| `7d295fc3` | docs | docs(website): render Mermaid fences as diagrams |
| `0815e59e` | code:local-forging | fix(local-forging): encode inherited names as named entrypoints |
| `d7eed2b8` | code:tezosx | fix(tezosx): send one canonical EVM public key in alias materialization |
| `4ce1c8b3` | code:local-forging,michel-codec,utils | perf(utils,local-forging,michel-codec): decode and encode hex with lookup tables |
| `1725aa1f` | tests | test(michel-codec): pin parseHex and hexBytes results on both decode paths |
| `f7c998cf` | code:michel-codec | perf(michel-codec): write length prefixes in place when packing |
| `a199916e` | code:michel-codec | fix(michel-codec): keep the low 8 bits of each packed byte |
| `33c3397b` | docs | docs(changelog): note Micheline signing in BeaconWallet.sign |
| `6ff0c9fe` | code:taquito | fix(taquito): ignore negative fee params and add a fee limit |
| `8b5c9bd9` | code:taquito | fix(taquito): reject a maxFeeMutez that is not a finite number of 0 or more |
| `74a03baf` | code:local-forging | fix(local-forging): encode Zarith and Michelson ints with bigint |
| `fba2c4d8` | code:local-forging | fix(local-forging): reject int16 and int32 values that do not fit |
| `bb1c1fdd` | comments:taquito | docs(taquito): add maxFeeMutez examples |
| `f9d67861` | comments:local-forging | docs(local-forging): document integer checks in LocalForger.forge and forger.mdx |
| `6fe2dbfe` | comments:michel-codec | docs(michel-codec): document MichelsonTypeError from typed pack and unpack |
| `d6eb6b0e` | comments:signer | docs(signer): say when InMemorySigner rejects a key |
| `665086db` | docs | docs(rpc): add Sapling diff offsets to the changelog |
| `e03c1919` | comments:sapling | docs(sapling): note viewer positions in the changelog and raw TypeDoc |
| `165c24a9` | comments:sapling | docs(sapling): document SpendingKeyRequiredError and key-less builders |
| `10cb954c` | comments:local-forging | docs(local-forging): state the UTF-8 byte limit in OversizedEntryPointError |
| `a839264d` | tests | test(integration): compare prepared operations with the node protocol |
| `e74a94c7` | docs | docs: match the changelog speedup to the measured benchmark |
| `67bc5cb7` | docs | docs(beacon-wallet): explain how Beacon connections work |
| `9ea00673` | docs | docs(beacon-wallet): check the Beacon page against 4.9.0-ecad |
| `9ecb99df` | tests | test(local-forging): cover integer ranges and malformed inputs |
| `e39f7211` | code:rpc | fix(rpc): reject unsupported Sapling offsets before caching |
| `5265cc5b` | code:local-forging | fix(local-forging): enforce the protocol range for each integer field |
| `5d16b61c` | docs | docs: describe constructor checks and local packing limits |
| `6587af8c` | docs | docs: document the entrypoint byte limit |
| `7497908b` | docs | docs: explain expanded Ed25519 key validation |
| `9bc5be32` | docs | docs: show how alias requests encode EVM keys |
| `1f438d7f` | docs | docs: scope RPC fallback and cancellation to individual reads |
| `d5f89009` | tests | test(taquito): exercise fee limits on forged bytes and counter retries |
| `118614d0` | tests | test(integration): reproduce surplus key requests in GitHub Actions |
| `51f2dbc3` | tests | ci(shadownet): request fresh keys on demand in GitHub Actions |
| `92f9abca` | tests | test(integration): distinguish setup failures and check both cached signer reads |
| `f57eb987` | code:taquito | fix(taquito): check the fee in unsigned bytes before every operation signature |
| `6a8d40eb` | tests | fix(integration): preserve successful signer reads and identify HTTP failures |
| `3b59397c` | tests | docs: explain fresh key demand and setup diagnostics in CI |
| `f8d5de78` | tests | test(michel-codec): keep constructor cases separate from the large-value tests |
| `fab281b8` | docs | docs: keep entrypoint and integer guidance independent |
| `05668a3c` | tests | test(michel-codec): assert the exported HexParseError class |
| `4863e41b` | docs | docs(beacon-wallet): remove dead links from the Beacon page |
| `e28689f7` | tests | test(integration): sign failing_noop on mainnet genesis without a mainnet node |
| `1bbe0835` | tests | ci(shadownet): retry 502-504 responses for about two minutes |
| `035245d4` | tests | perf(ci): speed up test:consumers 4.8x, containerize browser smoke, deduplicate matrix, add routing & telemetry |
| `e47a1139` | tests | feat(ci): add Shadownet RPC failover, HTTP 500 diagnostics, and shard staggering |
| `ab7fdbfe` | ci-tooling | fix(ci): isolate each consumer type fixture in its own parallel tsc program |
| `74d447d7` | tests | fix(ci): classify Octez error arrays by id even when kind is omitted |
| `f6e6ca89` | ci-tooling | fix(ci): route taquito-core to http-utils-test and shared tsconfigs to browser-package-smoke |
| `ba34576d` | code:taquito | perf(taquito): parallelize .at() RPC calls and memoize immutable contract schemas |
| `e53995b9` | tests | fix(ci): pass networkName to configureRpcCache in createAddress for Shadownet failover |
| `4a85226a` | code:http-utils | feat(http-utils): add opt-in transient HTTP 500 body classification without masking protocol errors |
| `2f83e574` | ci-tooling | fix(ci): honor PLAYWRIGHT_CHROMIUM_CHANNEL in test-synthetic-hash-consumers |
| `7e0acc2c` | code:taquito | fix(taquito): cache only immutable contract code/schemas and fetch fresh storage on cache hits |
| `2c0290e0` | ci-tooling | Let Shadownet failover handle transient 500 responses before retrying the same node |
| `52164eb5` | code:contracts-library | feat(contracts-library): support compact type-only ABI bundling and CLI pull helper |
| `80619621` | code:http-utils,michel-codec,rpc | fix(http,rpc,codec): handle null-proto query, bound RpcClientCache, reuse TextDecoder |
| `10a4c6df` | code:http-utils | fix(http-utils): classify Octez error arrays by id even when kind is omitted |
| `e30415d6` | ci-tooling | Fail CI telemetry stages when the command cannot start |
| `45be0b57` | code:taquito | fix(taquito): verify WalletOperation confirmation ancestry and bound backfill |
| `3d514eb7` | code:taquito | fix(taquito): guard ContractDefinitionCache writes with generation counter across clear() |
| `16732179` | code:taquito | fix(taquito): pin tip hash in isInCurrentBranch and backfill forward from prevHead |
| `1a4386bb` | code:remote-signer | fix(remote-signer): support tz4/tz5 signatures and verify/cache publicKey |
| `138cd9de` | code:taquito | Isolate contract code and entrypoints across concurrent and cached reads |
| `709f0e94` | code:rpc,taquito | perf(rpc,taquito): reduce API wire bytes via compact confirmation, narrow endpoints, and constant reuse |
| `9f3c1dc9` | code:taquito | Scan every missed block and count wallet confirmations from re-inclusion |
| `c8008421` | code:remote-signer | fix(remote-signer): return valid BLsig for tz4 sig field |
| `8eae79c9` | code:taquito | perf(taquito): default Context and TezosToolkit packer to MichelCodecPacker |
| `d77c2ee9` | tests | test(integration): fix argument types in failover and fresh-key specs |
| `79c3cfd3` | code:taquito | fix(taquito): cache contract definitions only for head reads |
| `47370312` | code:rpc,taquito | style: format with prettier |
| `e0ece00d` | code:contracts-library | style: format with prettier |
| `0ff8c474` | code:taquito | fix(taquito): wait for re-inclusion after a wallet operation reorg |
| `3f04b98d` | tests | test(integration): fail over a 404 for a block hash the primary has not seen |
| `c56b4f6e` | tests | test(integration): fail over a 404 only for reads of the block itself |
| `4443f339` | tests | test(integration): unshield to a new address in the proving-key Sapling spec |
| `fe00dd5b` | code:core,signer | fix(signer): return BLsig in SignResult.sig for BLS keys |
| `0ce7d567` | code:http-utils | fix(http-utils): document transient 500 retries and log the retry reason |
| `715efa07` | tests | test(integration): fix fa21 and new-account funding flakes on Shadownet |
| `2d6173a6` | code:taquito | test(contracts-library): cover the pull CLI and document type-only ABIs |
| `b029e104` | ci-tooling | chore(scripts): add a wire benchmark for representative RPC flows |
| `6b5810c0` | ci-tooling | chore(scripts): add CPU micro-benchmarks and pick fresh pending operations |
| `1f96a821` | ci-tooling | style(scripts): format wire benchmark |
| `2c79a22c` | tests | ci: pin the Playwright image by digest and stop retrying keygen errors |
| `4c875d1d` | code:taquito | perf(taquito): key the contract cache by address and add Tezos.clearContractCache() |
| `d895e94c` | ci-tooling | chore(scripts): replay recorded Shadownet responses in the wire benchmark |
| `32ec7d84` | code:http-utils | feat(http-utils): accept retry count and base delay in HttpBackendOptions |
| `9add5299` | code:taquito | perf(taquito): start independent preparation and estimation reads together |
| `d239dae6` | tests | test(integration): try each Shadownet RPC twice before failing over |
| `900066f0` | ci-tooling | test(scripts): move the replay head on request in the wire-bench test |
| `c1170a77` | tests | docs(signer): mention BLsig and mdsig in SignResult.sig |
| `671030ac` | ci-tooling | chore(scripts): drop the executable bit from ci-telemetry.test.js |
| `baa31203` | code:taquito | fix(taquito): retry wallet reorg reads that a lagging RPC node answers with 404 |
| `96e0c18a` | comments:taquito | docs(taquito): say that a wallet reorg can lower currentConfirmation |
| `30a85ca7` | comments:http-utils | docs(http-utils): document per-instance retry options and injection retries |
| `ba17c71b` | tests | fix(integration-tests): send a failover 429 to the next endpoint |
| `b77fbe90` | tests | chore(contracts-library): drop the exec bit from the CLI spec and space the docs heading |
| `0b37f564` | comments:taquito | docs(taquito): say that confirmation counts before the last event are provisional |
| `afde4061` | comments:taquito | docs(taquito): drop isInCurrentBranch() from the provisional-count note |
| `a99d07d3` | docs | docs(contracts-library): fix a typo in the contractsLibrary example comment |
| `0ef248cf` | tests | fix(integration-tests): keep requests on the RPC that answered a failover |
| `a0f0523f` | docs | docs(beacon-wallet): say Beacon uses the active account for sign requests |
| `65f95e11` | tests | fix(integration-tests): share the current RPC endpoint across toolkits |
| `999abfb8` | tests | fix(integration-tests): route test-built Shadownet clients through the shared endpoint |
| `4d842a55` | tests | docs(integration-tests): state when an injection can still reach another node |
| `3f64468e` | code:local-forging,michel-codec | fix(michel-codec,local-forging): stop Micheline decoding past 1000 levels |
