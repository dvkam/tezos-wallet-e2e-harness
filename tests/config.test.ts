import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseConsumerConfig } from '../src/config.ts'

test('requires a valid extension ID for the custom picker', () => {
  const extensionId = 'a'.repeat(32)
  assert.deepEqual(parseConsumerConfig(new URLSearchParams()), { picker: 'default' })
  assert.deepEqual(parseConsumerConfig(new URLSearchParams({ picker: 'custom', extensionId })), {
    picker: 'custom', extensionId
  })
  for (const value of ['picker=custom', 'picker=custom&extensionId=invalid', 'picker=wrong']) {
    assert.throws(() => parseConsumerConfig(new URLSearchParams(value)))
  }
})

test('accepts the supported P2P wallet pickers only', () => {
  for (const wallet of ['kukai', 'maroni', 'amami']) {
    assert.deepEqual(parseConsumerConfig(new URLSearchParams({ picker: 'p2p', wallet })), { picker: 'p2p', wallet })
  }
  for (const value of ['picker=p2p', 'picker=p2p&wallet=temple', 'picker=p2p&wallet=umami']) {
    assert.throws(() => parseConsumerConfig(new URLSearchParams(value)))
  }
})
