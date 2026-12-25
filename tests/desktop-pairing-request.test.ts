import assert from 'node:assert/strict'
import { test } from 'node:test'
import bs58check from 'bs58check'
import { decodePairingRequest } from '../e2e/desktop/pairing-request.ts'

const encode = (value: unknown) => bs58check.encode(Buffer.from(JSON.stringify(value)))

test('decodes the public fields of a Beacon P2P pairing descriptor and nothing else', () => {
  const descriptor = encode({
    id: 'a1', type: 'p2p-pairing-request', name: 'Maroni lifecycle test', version: '3',
    publicKey: 'b'.repeat(64), relayServer: 'beacon-node-1.octez.io'
  })
  assert.deepEqual(decodePairingRequest(descriptor), { type: 'p2p-pairing-request', version: '3', relayServer: 'beacon-node-1.octez.io' })
})

test('rejects a descriptor that is not a checksummed pairing request', () => {
  const valid = encode({ type: 'p2p-pairing-request', version: '3', relayServer: 'beacon-node-1.octez.io' })
  const flipped = valid.slice(0, -1) + (valid.endsWith('1') ? '2' : '1')
  for (const descriptor of ['', 'not base58 !', flipped, bs58check.encode(Buffer.from('plain text'))]) {
    assert.throws(() => decodePairingRequest(descriptor), /not a Base58Check-encoded JSON object/)
  }
  for (const incomplete of [{ type: 'p2p-pairing-request', version: '3' }, { version: '3', relayServer: 'r' }, { type: '', version: '3', relayServer: 'r' }]) {
    assert.throws(() => decodePairingRequest(encode(incomplete)))
  }
})
