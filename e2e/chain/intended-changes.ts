// Differences between lanes that Taquito made on purpose. Each entry pins the value on the
// older lane and on the newer lane at one path of a case's observation, and names the Taquito
// commits that explain it. The differential accepts a difference only when an entry matches it
// exactly. An entry whose change does not show up is reported too, because then the build under
// test lacks a change the release is supposed to carry.

export type LanePair = 'stable-candidate' | 'candidate-remote'
export type IntendedChange = {
  case: string
  between: LanePair
  // Dot path into the observation. '' means the whole observation.
  path: string
  from: unknown
  to: unknown
  // Short hashes in ecadlabs/taquito.
  commits: string[]
  note: string
}

export const intendedChanges: IntendedChange[] = [
  {
    case: 'rpc.wire-paths', between: 'stable-candidate', path: 'untilInjection',
    from: {"GET /chains/main/blocks/<block>/context/constants":3,"GET /chains/main/blocks/<block>/context/contracts/<address>":2,"GET /chains/main/blocks/<block>/context/contracts/<address>/manager_key":4,"GET /chains/main/blocks/<block>/header":2,"GET /chains/main/blocks/<block>/protocols":3,"GET /chains/main/chain_id":1,"GET /chains/main/mempool/filter":1,"POST /chains/main/blocks/<block>/helpers/preapply/operations":1,"POST /chains/main/blocks/<block>/helpers/scripts/simulate_operation":1,"POST /injection/operation":1},
    to: {"GET /chains/main/blocks/<block>/context/constants":3,"GET /chains/main/blocks/<block>/context/contracts/<address>":2,"GET /chains/main/blocks/<block>/context/contracts/<address>/manager_key":4,"GET /chains/main/blocks/<block>/hash":2,"GET /chains/main/blocks/<block>/protocols":3,"GET /chains/main/chain_id":1,"GET /chains/main/mempool/filter":1,"POST /chains/main/blocks/<block>/helpers/preapply/operations":1,"POST /chains/main/blocks/<block>/helpers/scripts/simulate_operation":1,"POST /injection/operation":1},
    commits: ['50639f97'],
    note: "Polling reads the head hash before it fetches a block."
  },
  {
    case: 'rpc.wire-paths', between: 'stable-candidate', path: 'duringConfirmation',
    from: ["GET /chains/main/blocks/<block>","GET /chains/main/blocks/<block>/context/constants","GET /chains/main/blocks/<block>/header"],
    to: ["GET /chains/main/blocks/<block>","GET /chains/main/blocks/<block>/context/constants","GET /chains/main/blocks/<block>/hash","GET /chains/main/blocks/<block>/header"],
    commits: ['50639f97'],
    note: "Polling reads the head hash before it fetches a block."
  },
  {
    case: 'rpc.fault.429', between: 'stable-candidate', path: 'getOnce',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":429,"message":"Http error response: (<n>) \"slow down\""},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['c7683166'],
    note: "A GET answered with HTTP 429 is asked once more."
  },
  {
    case: 'rpc.fault.429', between: 'stable-candidate', path: 'getOnceRetryAfter1',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":429,"message":"Http error response: (<n>) \"slow down\""},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['c7683166'],
    note: "A GET answered with HTTP 429 and Retry-After: 1 is asked once more. rpc.fault.429 checks by the proxy's clock that the second request waits that second."
  },
  {
    case: 'rpc.fault.429', between: 'stable-candidate', path: 'getTwice',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":429,"message":"Http error response: (<n>) \"slow down\""},"requests":1,"forwarded":0},
    to: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":429,"message":"Http error response: (<n>) \"slow down\""},"requests":2,"forwarded":0},
    commits: ['c7683166'],
    note: "A GET answered with HTTP 429 is asked once more, and only once."
  },
  {
    case: 'rpc.fault.5xx', between: 'stable-candidate', path: 'faults.get502Once',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":502,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['2e42c5a1'],
    note: "Reads and simulations retry HTTP 502, 503 and 504 once."
  },
  {
    case: 'rpc.fault.5xx', between: 'stable-candidate', path: 'faults.get502Twice',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":502,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":502,"message":"Http error response: (<n>) \"unavailable\""},"requests":2,"forwarded":0},
    commits: ['2e42c5a1'],
    note: "Reads and simulations retry HTTP 502, 503 and 504 once."
  },
  {
    case: 'rpc.fault.5xx', between: 'stable-candidate', path: 'faults.get503Once',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['2e42c5a1'],
    note: "Reads and simulations retry HTTP 502, 503 and 504 once."
  },
  {
    case: 'rpc.fault.5xx', between: 'stable-candidate', path: 'faults.get503Twice',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":2,"forwarded":0},
    commits: ['2e42c5a1'],
    note: "Reads and simulations retry HTTP 502, 503 and 504 once."
  },
  {
    case: 'rpc.fault.5xx', between: 'stable-candidate', path: 'faults.get504Once',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":504,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['2e42c5a1'],
    note: "Reads and simulations retry HTTP 502, 503 and 504 once."
  },
  {
    case: 'rpc.fault.5xx', between: 'stable-candidate', path: 'faults.get504Twice',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":504,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":504,"message":"Http error response: (<n>) \"unavailable\""},"requests":2,"forwarded":0},
    commits: ['2e42c5a1'],
    note: "Reads and simulations retry HTTP 502, 503 and 504 once."
  },
  {
    case: 'rpc.fault.5xx', between: 'stable-candidate', path: 'faults.post503Once',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['2e42c5a1'],
    note: "Reads and simulations retry HTTP 502, 503 and 504 once."
  },
  {
    case: 'rpc.fault.retry-options', between: 'stable-candidate', path: 'threeFailuresWithRetryCount3',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":2,"forwarded":0},
    commits: ['2e42c5a1'],
    note: "One default retry of HTTP 503. Neither build reads retryCount."
  },
  {
    case: 'rpc.fault.retry-options', between: 'stable-candidate', path: 'oneFailureWithRetryCount0',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['2e42c5a1'],
    note: "One default retry of HTTP 503. Neither build reads retryCount."
  },
  {
    case: 'rpc.fault.timeout', between: 'stable-candidate', path: 'lateBody',
    from: {"result":"ok","requests":1,"forwarded":1},
    to: {"result":{"thrown":true,"class":"HttpTimeoutError","chain":["HttpTimeoutError","NetworkError","TaquitoError","Error"],"name":"HttpTimeoutError","message":"HTTP request timeout of <n>ms exceeded"},"requests":1,"forwarded":1},
    commits: ['4dcd6af8'],
    note: "The request timeout stays active while the response body is read."
  },
  {
    case: 'rpc.fault.injection', between: 'stable-candidate', path: 'injection.badGateway',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":502,"message":"Http error response: (<n>) \"bad gateway\""},"injectionRequests":1,"onChain":0},
    to: {"result":{"thrown":false,"applied":true},"injectionRequests":2,"onChain":1},
    commits: ['2e42c5a1'],
    note: "An injection answered with HTTP 502 is sent again."
  },
  {
    case: 'offline.forge-edge', between: 'stable-candidate', path: 'inputs.feeFraction',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":"not hex","node":"rejects","sameBytes":null},
    commits: ['905e1cb7'],
    note: "25.1.1 changes the shared BigNumber rounding once a wallet receipt or consumedGas is read, and the forger then rounds fractions. On 25.1.1 the outcome depends on which case ran first."
  },
  {
    case: 'offline.forge-edge', between: 'stable-candidate', path: 'inputs.intFraction',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Cannot read properties of null (reading 'reverse')"},"node":"rejects","sameBytes":null},
    commits: ['905e1cb7'],
    note: "25.1.1 changes the shared BigNumber rounding once a wallet receipt or consumedGas is read, and the forger then rounds fractions. On 25.1.1 the outcome depends on which case ran first."
  },
  {
    case: 'offline.depth-limits', between: 'stable-candidate', path: 'depth.sequences40',
    from: {"unpack":"no result within 30 seconds","parse":"ok","pack":"ok"},
    to: {"unpack":"ok","parse":"ok","pack":"ok"},
    commits: ['0d38b851'],
    note: "Packed data is decoded in one pass. 25.1.1 needs exponential time for nested values."
  },
  {
    case: 'offline.depth-limits', between: 'stable-candidate', path: 'depth.sequences1000',
    from: {"unpack":"no result within 30 seconds","parse":"ok","pack":"ok"},
    to: {"unpack":"ok","parse":"ok","pack":"ok"},
    commits: ['0d38b851'],
    note: "Packed data is decoded in one pass. 25.1.1 needs exponential time for nested values."
  },
  {
    case: 'offline.depth-limits', between: 'stable-candidate', path: 'depth.sequences1001',
    from: {"unpack":"no result within 30 seconds","parse":"ok","pack":"ok"},
    to: {"unpack":"ok","parse":"ok","pack":"ok"},
    commits: ['0d38b851'],
    note: "Packed data is decoded in one pass. 25.1.1 needs exponential time for nested values."
  },
  {
    case: 'offline.depth-limits', between: 'stable-candidate', path: 'depth.sequences1002',
    from: {"unpack":"no result within 30 seconds","parse":"ok","pack":"ok"},
    to: {"unpack":"ok","parse":"ok","pack":"ok"},
    commits: ['0d38b851'],
    note: "Packed data is decoded in one pass. 25.1.1 needs exponential time for nested values."
  },
  {
    case: 'estimate.mempool-filter', between: 'candidate-remote', path: 'fees.negativeMinimalFees',
    from: {"suggestedFeeMutez":249,"minimalFeeMutez":269,"gasLimit":2169},
    to: {"suggestedFeeMutez":489,"minimalFeeMutez":469,"gasLimit":2169},
    commits: ['6ff0c9fe', 'f57eb987'],
    note: "Invalid mempool filter fields fall back to the default fee parameter."
  },
  {
    case: 'estimate.mempool-filter', between: 'candidate-remote', path: 'fees.fractionalMinimalFees',
    from: {"suggestedFeeMutez":490,"minimalFeeMutez":470,"gasLimit":2169},
    to: {"suggestedFeeMutez":489,"minimalFeeMutez":469,"gasLimit":2169},
    commits: ['6ff0c9fe', 'f57eb987'],
    note: "Invalid mempool filter fields fall back to the default fee parameter."
  },
  {
    case: 'estimate.mempool-filter', between: 'candidate-remote', path: 'fees.negativeGasPrice',
    from: {"suggestedFeeMutez":56,"minimalFeeMutez":36,"gasLimit":2169},
    to: {"suggestedFeeMutez":489,"minimalFeeMutez":469,"gasLimit":2169},
    commits: ['6ff0c9fe', 'f57eb987'],
    note: "Invalid mempool filter fields fall back to the default fee parameter."
  },
  {
    case: 'estimate.mempool-filter', between: 'candidate-remote', path: 'fees.threeEntryRatio',
    from: {"suggestedFeeMutez":641,"minimalFeeMutez":621,"gasLimit":2169},
    to: {"suggestedFeeMutez":489,"minimalFeeMutez":469,"gasLimit":2169},
    commits: ['6ff0c9fe', 'f57eb987'],
    note: "Invalid mempool filter fields fall back to the default fee parameter."
  },
  {
    case: 'fee.max-fee-mutez', between: 'candidate-remote', path: 'maxFeeMutez.oneMutezBelowTheFee',
    from: {"thrown":false,"applied":true},
    to: {"thrown":true,"class":"FeeLimitExceededError","chain":["FeeLimitExceededError","ParameterValidationError","TaquitoError","Error"],"name":"FeeLimitExceededError","message":"Operation fee <n> mutez exceeds maxFeeMutez of <n>."},
    commits: ['6ff0c9fe', '8b5c9bd9', 'f57eb987'],
    note: "config.maxFeeMutez is new. Older builds ignore the key."
  },
  {
    case: 'fee.max-fee-mutez', between: 'candidate-remote', path: 'maxFeeMutez.notANumber',
    from: {"thrown":false,"applied":true},
    to: {"thrown":true,"class":"InvalidFeeLimitError","chain":["InvalidFeeLimitError","TezosToolkitConfigError","TaquitoError","Error"],"name":"InvalidFeeLimitError","message":"Invalid maxFeeMutez NaN. Use a nonnegative safe integer."},
    commits: ['6ff0c9fe', '8b5c9bd9', 'f57eb987'],
    note: "config.maxFeeMutez is new. Older builds ignore the key."
  },
  {
    case: 'fee.max-fee-mutez', between: 'candidate-remote', path: 'maxFeeMutez.negative',
    from: {"thrown":false,"applied":true},
    to: {"thrown":true,"class":"InvalidFeeLimitError","chain":["InvalidFeeLimitError","TezosToolkitConfigError","TaquitoError","Error"],"name":"InvalidFeeLimitError","message":"Invalid maxFeeMutez -<n>. Use a nonnegative safe integer."},
    commits: ['6ff0c9fe', '8b5c9bd9', 'f57eb987'],
    note: "config.maxFeeMutez is new. Older builds ignore the key."
  },
  {
    case: 'fee.max-fee-mutez', between: 'candidate-remote', path: 'maxFeeMutez.fraction',
    from: {"thrown":false,"applied":true},
    to: {"thrown":true,"class":"InvalidFeeLimitError","chain":["InvalidFeeLimitError","TezosToolkitConfigError","TaquitoError","Error"],"name":"InvalidFeeLimitError","message":"Invalid maxFeeMutez <n>.<n>. Use a nonnegative safe integer."},
    commits: ['6ff0c9fe', '8b5c9bd9', 'f57eb987'],
    note: "config.maxFeeMutez is new. Older builds ignore the key."
  },
  {
    case: 'fee.max-fee-mutez', between: 'candidate-remote', path: 'maxFeeMutez.walletApiOneMutezBelowTheFee',
    from: {"thrown":false,"applied":true},
    to: {"thrown":true,"class":"FeeLimitExceededError","chain":["FeeLimitExceededError","ParameterValidationError","TaquitoError","Error"],"name":"FeeLimitExceededError","message":"Operation fee <n> mutez exceeds maxFeeMutez of <n>."},
    commits: ['6ff0c9fe', '8b5c9bd9', 'f57eb987'],
    note: "config.maxFeeMutez is new. Older builds ignore the key."
  },
  {
    case: 'bigmap.read-write', between: 'candidate-remote', path: 'singleKeyLookupRequests',
    from: ["POST /chains/main/blocks/<block>/helpers/scripts/pack_data","GET /chains/main/blocks/<block>/context/big_maps/<id>/<expr>"],
    to: ["GET /chains/main/blocks/<block>/context/big_maps/<id>/<expr>"],
    commits: ['8eae79c9'],
    note: "The default packer is local, so key lookups no longer call pack_data."
  },
  {
    case: 'bigmap.read-write', between: 'candidate-remote', path: 'packDataRequests',
    from: 7,
    to: 0,
    commits: ['8eae79c9'],
    note: "The default packer is local, so key lookups no longer call pack_data."
  },
  {
    case: 'entrypoint.names', between: 'candidate-remote', path: 'entrypoints.toString.parameter',
    from: {"thrown":true,"class":"InvalidHexStringError","chain":["InvalidHexStringError","ParameterValidationError","TaquitoError","Error"],"name":"InvalidHexStringError","message":"Invalid hex string \"<hex>unction tostring() { [native code] }<n>\""},
    to: {"thrown":false,"applied":true},
    commits: ['0815e59e'],
    note: "Entrypoints named after Object.prototype members forge as named entrypoints."
  },
  {
    case: 'entrypoint.names', between: 'candidate-remote', path: 'entrypoints.toString.methodsObject',
    from: {"thrown":true,"class":"InvalidHexStringError","chain":["InvalidHexStringError","ParameterValidationError","TaquitoError","Error"],"name":"InvalidHexStringError","message":"Invalid hex string \"<hex>unction tostring() { [native code] }<n>\""},
    to: {"thrown":false,"applied":true},
    commits: ['0815e59e'],
    note: "Entrypoints named after Object.prototype members forge as named entrypoints."
  },
  {
    case: 'entrypoint.names', between: 'candidate-remote', path: 'entrypoints.constructor.parameter',
    from: {"thrown":true,"class":"InvalidHexStringError","chain":["InvalidHexStringError","ParameterValidationError","TaquitoError","Error"],"name":"InvalidHexStringError","message":"Invalid hex string \"<hex>unction object() { [native code] }<n>\""},
    to: {"thrown":false,"applied":true},
    commits: ['0815e59e'],
    note: "Entrypoints named after Object.prototype members forge as named entrypoints."
  },
  {
    case: 'entrypoint.names', between: 'candidate-remote', path: 'entrypoints.constructor.methodsObject',
    from: {"thrown":true,"class":"InvalidHexStringError","chain":["InvalidHexStringError","ParameterValidationError","TaquitoError","Error"],"name":"InvalidHexStringError","message":"Invalid hex string \"<hex>unction object() { [native code] }<n>\""},
    to: {"thrown":false,"applied":true},
    commits: ['0815e59e'],
    note: "Entrypoints named after Object.prototype members forge as named entrypoints."
  },
  {
    case: 'micheline.depth-onchain', between: 'candidate-remote', path: 'depth.withFeeLimit1002',
    from: {"thrown":false,"applied":true},
    to: {"thrown":true,"class":"OperationDecodingError","chain":["OperationDecodingError","ParameterValidationError","TaquitoError","Error"],"name":"OperationDecodingError","message":"Micheline value is nested deeper than <n> levels"},
    commits: ['3f64468e', 'f57eb987'],
    note: "With maxFeeMutez set Taquito decodes before signing, and decoding stops at 1000 levels."
  },
  {
    case: 'contract.cache', between: 'candidate-remote', path: 'firstAtRequests',
    from: ["GET /chains/main/blocks/<block>/context/contracts/<address>","GET /chains/main/blocks/<block>/context/contracts/<address>/entrypoints"],
    to: ["GET /chains/main/blocks/<block>/context/contracts/<address>/entrypoints","GET /chains/main/blocks/<block>/context/contracts/<address>/script"],
    commits: ['709f0e94'],
    note: "The read adapter fetches /script instead of the whole contract."
  },
  {
    case: 'contract.cache', between: 'candidate-remote', path: 'secondAtRequests',
    from: ["GET /chains/main/blocks/<block>/context/contracts/<address>","GET /chains/main/blocks/<block>/context/contracts/<address>/entrypoints"],
    to: ["GET /chains/main/blocks/<block>/context/contracts/<address>/storage"],
    commits: ['ba34576d', '7e0acc2c'],
    note: "A cached contract definition is reused and only the storage is read again."
  },
  {
    case: 'contract.cache', between: 'candidate-remote', path: 'hasClearContractCache',
    from: false,
    to: true,
    commits: ['4c875d1d'],
    note: "TezosToolkit.clearContractCache() is new."
  },
  {
    case: 'contract.cache', between: 'candidate-remote', path: 'atRequestsAfterClear',
    from: null,
    to: ["GET /chains/main/blocks/<block>/context/contracts/<address>/entrypoints","GET /chains/main/blocks/<block>/context/contracts/<address>/script"],
    commits: ['4c875d1d'],
    note: "TezosToolkit.clearContractCache() is new."
  },
  {
    case: 'contract.cache', between: 'candidate-remote', path: 'secondAtRequestsWithCacheOff',
    from: ["GET /chains/main/blocks/<block>/context/contracts/<address>","GET /chains/main/blocks/<block>/context/contracts/<address>/entrypoints"],
    to: ["GET /chains/main/blocks/<block>/context/contracts/<address>/entrypoints","GET /chains/main/blocks/<block>/context/contracts/<address>/script"],
    commits: ['709f0e94'],
    note: "The read adapter fetches /script instead of the whole contract."
  },
  {
    case: 'rpc.wire-paths', between: 'candidate-remote', path: 'untilInjection',
    from: {"GET /chains/main/blocks/<block>/context/constants":3,"GET /chains/main/blocks/<block>/context/contracts/<address>":2,"GET /chains/main/blocks/<block>/context/contracts/<address>/manager_key":4,"GET /chains/main/blocks/<block>/hash":2,"GET /chains/main/blocks/<block>/protocols":3,"GET /chains/main/chain_id":1,"GET /chains/main/mempool/filter":1,"POST /chains/main/blocks/<block>/helpers/preapply/operations":1,"POST /chains/main/blocks/<block>/helpers/scripts/simulate_operation":1,"POST /injection/operation":1},
    to: {"GET /chains/main/blocks/<block>/context/constants":2,"GET /chains/main/blocks/<block>/context/contracts/<address>/counter":2,"GET /chains/main/blocks/<block>/context/contracts/<address>/manager_key":2,"GET /chains/main/blocks/<block>/hash":2,"GET /chains/main/blocks/<block>/protocols":3,"GET /chains/main/chain_id":1,"GET /chains/main/mempool/filter":1,"POST /chains/main/blocks/<block>/helpers/preapply/operations":1,"POST /chains/main/blocks/<block>/helpers/scripts/simulate_operation":1,"POST /injection/operation":1},
    commits: ['709f0e94', '9add5299'],
    note: "Preparation reads /counter and reuses constants and the reveal check. Confirmation reads the shell header and operation hashes instead of whole blocks."
  },
  {
    case: 'rpc.wire-paths', between: 'candidate-remote', path: 'duringConfirmation',
    from: ["GET /chains/main/blocks/<block>","GET /chains/main/blocks/<block>/context/constants","GET /chains/main/blocks/<block>/hash","GET /chains/main/blocks/<block>/header"],
    to: ["GET /chains/main/blocks/<block>/context/constants","GET /chains/main/blocks/<block>/hash","GET /chains/main/blocks/<block>/header/shell","GET /chains/main/blocks/<block>/operation_hashes"],
    commits: ['709f0e94', '9add5299'],
    note: "Preparation reads /counter and reuses constants and the reveal check. Confirmation reads the shell header and operation hashes instead of whole blocks."
  },
  {
    case: 'signer.tz4', between: 'candidate-remote', path: 'signature',
    from: {"prefix":"BLsig","sigPrefix":"sig","sigIsPrefixSig":false,"signedBytesAreBytesPlusSignature":true},
    to: {"prefix":"BLsig","sigPrefix":"BLsig","sigIsPrefixSig":true,"signedBytesAreBytesPlusSignature":true},
    commits: ['fe00dd5b'],
    note: "SignResult.sig is the BLsig form for BLS keys. Before, it held the 96 bytes behind the prefix of a generic signature, which octez-client does not read: the check on SignResult.sig is a known failure on stable and candidate."
  },
  {
    case: 'rpc.fault.5xx', between: 'candidate-remote', path: 'faults.get500HtmlWithRetryTransient500',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":500,"message":"Http error response: (<n>) <html><body><n> Internal Server Error</body></html>"},"requests":1,"forwarded":0},
    to: {"result":"ok","requests":2,"forwarded":1},
    commits: ['4a85226a'],
    note: "retryTransient500 retries an HTTP 500 that is not a protocol error."
  },
  {
    case: 'rpc.fault.retry-options', between: 'candidate-remote', path: 'threeFailuresWithRetryCount3',
    from: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":2,"forwarded":0},
    to: {"result":"ok","requests":4,"forwarded":1},
    commits: ['32ec7d84'],
    note: "HttpBackend takes retryCount and retryBaseMs and validates them."
  },
  {
    case: 'rpc.fault.retry-options', between: 'candidate-remote', path: 'oneFailureWithRetryCount0',
    from: {"result":"ok","requests":2,"forwarded":1},
    to: {"result":{"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":503,"message":"Http error response: (<n>) \"unavailable\""},"requests":1,"forwarded":0},
    commits: ['32ec7d84'],
    note: "HttpBackend takes retryCount and retryBaseMs and validates them."
  },
  {
    case: 'rpc.fault.retry-options', between: 'candidate-remote', path: 'negativeRetryCount',
    from: {"thrown":false,"value":"constructed"},
    to: {"thrown":true,"class":"RangeError","chain":["RangeError","Error"],"name":"RangeError","message":"retryCount must be a non-negative integer, got -1"},
    commits: ['32ec7d84'],
    note: "HttpBackend takes retryCount and retryBaseMs and validates them."
  },
  {
    case: 'rpc.fault.retry-options', between: 'candidate-remote', path: 'fractionalRetryBase',
    from: {"thrown":false,"value":"constructed"},
    to: {"thrown":true,"class":"RangeError","chain":["RangeError","Error"],"name":"RangeError","message":"retryBaseMs must be a finite non-negative number, got NaN"},
    commits: ['32ec7d84'],
    note: "HttpBackend takes retryCount and retryBaseMs and validates them."
  },
  {
    case: 'rpc.fault.retry-options', between: 'candidate-remote', path: 'exportsIsTransientHttp500Body',
    from: false,
    to: true,
    commits: ['4a85226a'],
    note: "isTransientHttp500Body is a new export."
  },
  {
    case: 'rpc.trace-code', between: 'candidate-remote', path: '',
    from: {"supported":false},
    to: {"supported":true,"failingScript":{"class":"HttpResponseError","status":500},"runCodeStorageMatches":true,"gatewayErrorOnce":{"result":"ok","requests":2,"forwarded":1}},
    commits: ['798efada', '281f4c05'],
    note: "RpcClient.traceCode is new. A trace_code request answered with HTTP 503 is asked once more."
  },
  {
    case: 'rpc.constants', between: 'candidate-remote', path: 'saplingOffsetNegative',
    from: {"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":500,"message":"Http error response: (<n>) [{\"kind\":\"permanent\",\"id\":\"proto.<n>-PsUshuai.context.storage_error\",\"missing_key\":[\"sapling\",\"index\",\"<n>\",\"roots_pos\"],\"function\":\"get\"}] "},
    to: {"thrown":true,"class":"ParameterValidationError","chain":["ParameterValidationError","TaquitoError","Error"],"name":"ParameterValidationError","message":"Invalid Sapling diff offsets: offsetCommitment must be an integer from <n> to <n>, got -<n>"},
    commits: ['0c93ba07', 'e39f7211'],
    note: "Sapling diff offsets are validated before any request."
  },
  {
    case: 'rpc.constants', between: 'candidate-remote', path: 'saplingOffsetTooLarge',
    from: {"thrown":true,"class":"HttpResponseError","chain":["HttpResponseError","NetworkError","TaquitoError","Error"],"name":"HttpResponseError","status":500,"message":"Http error response: (<n>) [{\"kind\":\"permanent\",\"id\":\"proto.<n>-PsUshuai.context.storage_error\",\"missing_key\":[\"sapling\",\"index\",\"<n>\",\"roots_pos\"],\"function\":\"get\"}] "},
    to: {"thrown":true,"class":"ParameterValidationError","chain":["ParameterValidationError","TaquitoError","Error"],"name":"ParameterValidationError","message":"Invalid Sapling diff offsets: offsetNullifier must be an integer from <n> to <n>, got <n>"},
    commits: ['0c93ba07', 'e39f7211'],
    note: "Sapling diff offsets are validated before any request."
  },
  {
    case: 'rpc.constants', between: 'candidate-remote', path: 'supportsSaplingDiffOffsets',
    from: null,
    to: true,
    commits: ['0c93ba07', 'e39f7211'],
    note: "Sapling diff offsets are validated before any request."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'parsedCounterTenToThe21',
    from: "1e+21",
    to: "1000000000000000000000",
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.feeEmpty',
    from: {"local":"hex","node":"accepts","sameBytes":true},
    to: {"local":{"class":"TypeError","message":"Invalid zarith number "},"node":"accepts","sameBytes":false},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.feeNegative',
    from: {"local":"not hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Invalid zarith number -1"},"node":"rejects","sameBytes":null},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.feeFraction',
    from: {"local":"not hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Invalid zarith number 1.5"},"node":"rejects","sameBytes":null},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.feeLeadingSpace',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Invalid zarith number  1"},"node":"rejects","sameBytes":null},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.feeNumber',
    from: {"local":{"class":"Error","message":"[BigNumber Error] String expected: 1000"},"node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Invalid zarith number 1000"},"node":"rejects","sameBytes":null},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.amountExponent',
    from: {"local":{"class":"Error","message":"[BigNumber Error] Not a base 10 number: 1e3"},"node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Invalid zarith number 1e3"},"node":"rejects","sameBytes":null},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.entrypointToString',
    from: {"local":"not hex","node":"accepts","sameBytes":false},
    to: {"local":"hex","node":"accepts","sameBytes":true},
    commits: ['0815e59e'],
    note: "Entrypoint names use own-property lookup and a UTF-8 byte limit."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.entrypointConstructor',
    from: {"local":"not hex","node":"accepts","sameBytes":false},
    to: {"local":"hex","node":"accepts","sameBytes":true},
    commits: ['0815e59e'],
    note: "Entrypoint names use own-property lookup and a UTF-8 byte limit."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.entrypointValueOf',
    from: {"local":"not hex","node":"accepts","sameBytes":false},
    to: {"local":"hex","node":"accepts","sameBytes":true},
    commits: ['0815e59e'],
    note: "Entrypoint names use own-property lookup and a UTF-8 byte limit."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.entrypointHasOwnProperty',
    from: {"local":"not hex","node":"accepts","sameBytes":false},
    to: {"local":"hex","node":"accepts","sameBytes":true},
    commits: ['0815e59e'],
    note: "Entrypoint names use own-property lookup and a UTF-8 byte limit."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.entrypoint32Ascii',
    from: {"local":{"class":"OversizedEntryPointError","message":"Invalid entrypoint length \"32\", maximum length is \"31\"."},"node":"rejects","sameBytes":null},
    to: {"local":{"class":"OversizedEntryPointError","message":"Invalid entrypoint length \"32\" bytes, maximum length is \"31\"."},"node":"rejects","sameBytes":null},
    commits: ['0815e59e'],
    note: "Entrypoint names use own-property lookup and a UTF-8 byte limit."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.entrypoint16TwoByteChars',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"OversizedEntryPointError","message":"Invalid entrypoint length \"32\" bytes, maximum length is \"31\"."},"node":"rejects","sameBytes":null},
    commits: ['0815e59e'],
    note: "Entrypoint names use own-property lookup and a UTF-8 byte limit."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.intFraction',
    from: {"local":{"class":"TypeError","message":"Cannot read properties of null (reading 'reverse')"},"node":"rejects","sameBytes":null},
    to: {"local":{"class":"UnexpectedMichelsonValueError","message":"Invalid Michelson value \"int: \"1.5\"\", unalbe to encode."},"node":"rejects","sameBytes":null},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.intEmpty',
    from: {"local":"hex","node":"accepts","sameBytes":true},
    to: {"local":{"class":"UnexpectedMichelsonValueError","message":"Invalid Michelson value \"int: \"\"\", unalbe to encode."},"node":"accepts","sameBytes":false},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.intPlusSign',
    from: {"local":"hex","node":"accepts","sameBytes":true},
    to: {"local":{"class":"UnexpectedMichelsonValueError","message":"Invalid Michelson value \"int: \"+1\"\", unalbe to encode."},"node":"accepts","sameBytes":false},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.intExponent',
    from: {"local":{"class":"Error","message":"[BigNumber Error] Not a base 10 number: 1e3"},"node":"rejects","sameBytes":null},
    to: {"local":{"class":"UnexpectedMichelsonValueError","message":"Invalid Michelson value \"int: \"1e3\"\", unalbe to encode."},"node":"rejects","sameBytes":null},
    commits: ['74a03baf'],
    note: "Zarith fields and Michelson ints are encoded with bigint and validated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.attestationSlot65536',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Expected an integer between 0 and 65535, got 65536"},"node":"rejects","sameBytes":null},
    commits: ['fba2c4d8', '5265cc5b'],
    note: "Fixed-width integer fields are range-checked instead of truncated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.attestationSlotNegative',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Expected an integer between 0 and 65535, got -1"},"node":"rejects","sameBytes":null},
    commits: ['fba2c4d8', '5265cc5b'],
    note: "Fixed-width integer fields are range-checked instead of truncated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.attestationLevelNegative',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Expected an integer between 0 and 2147483647, got -1"},"node":"rejects","sameBytes":null},
    commits: ['fba2c4d8', '5265cc5b'],
    note: "Fixed-width integer fields are range-checked instead of truncated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.attestationLevelTwoToThe31',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Expected an integer between 0 and 2147483647, got 2147483648"},"node":"rejects","sameBytes":null},
    commits: ['fba2c4d8', '5265cc5b'],
    note: "Fixed-width integer fields are range-checked instead of truncated."
  },
  {
    case: 'offline.forge-edge', between: 'candidate-remote', path: 'inputs.attestationRoundFraction',
    from: {"local":"hex","node":"rejects","sameBytes":null},
    to: {"local":{"class":"TypeError","message":"Expected an integer between 0 and 2147483647, got 1.5"},"node":"rejects","sameBytes":null},
    commits: ['fba2c4d8', '5265cc5b'],
    note: "Fixed-width integer fields are range-checked instead of truncated."
  },
  {
    case: 'offline.depth-limits', between: 'candidate-remote', path: 'depth.sequences1002',
    from: {"unpack":"ok","parse":"ok","pack":"ok"},
    to: {"unpack":{"class":"MichelineParseError","message":"packed data is nested deeper than 1000 levels"},"parse":{"class":"OperationDecodingError","message":"Micheline value is nested deeper than 1000 levels"},"pack":"ok"},
    commits: ['3f64468e'],
    note: "Decoding stops at 1000 nesting levels with a decoding error."
  },
  {
    case: 'offline.depth-limits', between: 'candidate-remote', path: 'depth.sequences100000',
    from: {"unpack":{"class":"RangeError","message":"Maximum call stack size exceeded"},"parse":{"class":"RangeError","message":"Maximum call stack size exceeded"},"pack":{"class":"RangeError","message":"Maximum call stack size exceeded"}},
    to: {"unpack":{"class":"MichelineParseError","message":"packed data is nested deeper than 1000 levels"},"parse":{"class":"OperationDecodingError","message":"Micheline value is nested deeper than 1000 levels"},"pack":{"class":"RangeError","message":"Maximum call stack size exceeded"}},
    commits: ['3f64468e'],
    note: "Decoding stops at 1000 nesting levels with a decoding error."
  },
  {
    case: 'offline.pack-edge', between: 'stable-candidate', path: 'inputs.keys.bls',
    from: {"class":"MichelsonTypeError","message":"public key base58 expected: BLpk1mh3AWrjQwGw21DArtKVGWhs5p6Gq96MYGB5iqrGPR1SbSAnfsqUXYEwPBNZxCjduueFEpsh"},
    to: "packed",
    commits: ['39edcc64'],
    note: "PACK accepts a BLS public key (BLpk) as a value of type key. The node packs it on every lane."
  },
  {
    case: 'offline.pack-edge', between: 'stable-candidate', path: 'inputs.tz4.address',
    from: {"class":"MichelsonTypeError","message":"address base58 expected: tz49q2VPWv5umiWjFTUuVvbARgFjPLycozCn"},
    to: "packed",
    commits: ['2e15216a'],
    note: "PACK accepts a tz4 address. The node packs it on every lane."
  },
  {
    case: 'offline.pack-edge', between: 'stable-candidate', path: 'inputs.tz4.keyHash',
    from: {"class":"MichelsonTypeError","message":"key hash base58 expected: tz49q2VPWv5umiWjFTUuVvbARgFjPLycozCn"},
    to: "packed",
    commits: ['2e15216a'],
    note: "PACK accepts a tz4 key hash. The node packs it on every lane."
  },
  {
    case: 'offline.pack-edge', between: 'candidate-remote', path: 'inputs.someWithoutArgument',
    from: {"local":"050309","node":"rejects"},
    to: {"local":{"class":"MichelsonTypeError","message":"option expected: {\"prim\":\"Some\"}"},"node":"rejects"},
    commits: ['0b21d7b1'],
    note: "Typed pack rejects constructors with the wrong number of arguments."
  },
  {
    case: 'offline.pack-edge', between: 'candidate-remote', path: 'inputs.someWithTwoArguments',
    from: {"local":{"class":"Error","message":"REPORT ME: iterator is done"},"node":"rejects"},
    to: {"local":{"class":"MichelsonTypeError","message":"option expected: {\"prim\":\"Some\",\"args\":[{\"int\":\"1\"},{\"int\":\"1\"}]}"},"node":"rejects"},
    commits: ['0b21d7b1'],
    note: "Typed pack rejects constructors with the wrong number of arguments."
  },
  {
    case: 'offline.pack-edge', between: 'candidate-remote', path: 'inputs.noneWithArgument',
    from: {"local":{"class":"Error","message":"REPORT ME: iterator is done"},"node":"rejects"},
    to: {"local":{"class":"MichelsonTypeError","message":"option expected: {\"prim\":\"None\",\"args\":[{\"int\":\"1\"}]}"},"node":"rejects"},
    commits: ['0b21d7b1'],
    note: "Typed pack rejects constructors with the wrong number of arguments."
  },
  {
    case: 'offline.pack-edge', between: 'candidate-remote', path: 'inputs.leftWithoutArgument',
    from: {"local":"050305","node":"rejects"},
    to: {"local":{"class":"MichelsonTypeError","message":"or expected: {\"prim\":\"Left\"}"},"node":"rejects"},
    commits: ['0b21d7b1'],
    note: "Typed pack rejects constructors with the wrong number of arguments."
  },
  {
    case: 'offline.pack-edge', between: 'candidate-remote', path: 'inputs.rightWithTwoArguments',
    from: {"local":{"class":"Error","message":"REPORT ME: iterator is done"},"node":"rejects"},
    to: {"local":{"class":"MichelsonTypeError","message":"or expected: {\"prim\":\"Right\",\"args\":[{\"string\":\"a\"},{\"string\":\"b\"}]}"},"node":"rejects"},
    commits: ['0b21d7b1'],
    note: "Typed pack rejects constructors with the wrong number of arguments."
  },
  {
    case: 'offline.pack-edge', between: 'candidate-remote', path: 'inputs.bytes150000',
    from: {"class":"RangeError","message":"Maximum call stack size exceeded"},
    to: "packed",
    commits: ['f7c998cf'],
    note: "Length prefixes are written in place, so large bytes values pack."
  },
  {
    case: 'offline.signer-keys', between: 'candidate-remote', path: 'keys.seedAndAnotherPublicKey',
    from: {"reportsAccountOf":"second half","signsAs":"seed"},
    to: {"class":"InvalidKeyError","name":"InvalidKeyError","message":"Invalid private key"},
    commits: ['4b3a4769'],
    note: "A 64-byte edsk whose public half does not match its seed is rejected."
  }
]
