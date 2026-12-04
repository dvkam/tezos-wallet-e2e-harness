import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifySignature } from '../lib/oracle.ts'
import { templeRawSignedBytes } from '../lib/temple-raw.ts'
import { requestPayloads } from '../src/request-payloads.ts'
import { tezosNetwork } from '../src/account.ts'

const fixture = JSON.parse(readFileSync('fixtures/account.json', 'utf8'))
// Returned by Temple 2.0.34 for requestPayloads.raw on 2026-11-30 (candidate lane).
const templeSignature = 'edsigu5j38Bvs511GR7QqzQ3QDdZ83fNu3znwzWwTcTDHj1aQFCHjrEERdh2u6Qdqz5jWRKyjgTRRgGZhYxWb1MzPUrssqx11Ch'

test('a Temple RAW signature covers its rewrapped bytes, not the requested payload', () => {
  assert.equal(verifySignature(requestPayloads.raw, fixture.publicKey, templeSignature), false)
  assert.equal(verifySignature(templeRawSignedBytes(requestPayloads.raw), fixture.publicKey, templeSignature), true)
})

test('the OPERATION payload is a 1 mutez self-transfer on the genesis branch, so it can never be injected', async () => {
  const { LocalForger } = await import('@taquito/local-forging')
  const parsed = await new LocalForger().parse(requestPayloads.operation.slice(2))
  assert.equal(requestPayloads.operation.slice(0, 2), '03')
  assert.equal(parsed.branch, 'BLockGenesisGenesisGenesisGenesisGenesisf79b5d1CoW2')
  assert.deepEqual(parsed.contents.map(content => [content.kind, Reflect.get(content, 'source'), Reflect.get(content, 'destination'), Reflect.get(content, 'amount')]),
    [['transaction', fixture.address, fixture.address, '1']])
})

test('an active account without a Tezos network is rejected', () => {
  assert.equal(tezosNetwork({ network: { type: 'mainnet' } }).type, 'mainnet')
  assert.throws(() => tezosNetwork({ address: 'tz1' }), /not a Tezos account/)
})
