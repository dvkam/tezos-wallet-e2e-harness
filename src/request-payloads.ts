// Fixed payloads shared by the request-types page and its spec.
export const requestPayloads = {
  // "Tezos wallet harness raw payload" as hex, without a Micheline or operation prefix.
  raw: '54657a6f732077616c6c6574206861726e65737320726177207061796c6f6164',
  // Watermark 03 and a transaction of 1 mutez from the fixture to itself, forged with
  // @taquito/local-forging. Its branch is the genesis block hash, so it can never be injected.
  operation: '03' + '8fcf233671b6a04fcf679d2a381c2544ea6c1ea29ba6157776ed8424c7ccd00b6c006b1195925ca88aafe7b7e6a0adf20b97ec20edb7e80701e807000100006b1195925ca88aafe7b7e6a0adf20b97ec20edb700',
  recipient: 'tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL'
} as const
