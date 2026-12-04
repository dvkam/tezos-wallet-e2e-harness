import { test } from 'node:test'
import assert from 'node:assert/strict'
import { afterCleanup } from '../lib/after-cleanup.ts'

test('evidence is published when cleanup throws, and the cleanup error still fails the run', async () => {
  let published = false
  await assert.rejects(afterCleanup(async () => { throw new Error('trace stop failed') }, async () => { published = true }), /trace stop failed/)
  assert.equal(published, true)
})

test('a publish failure such as a failed secret scan is reported after clean cleanup', async () => {
  const order: string[] = []
  await assert.rejects(afterCleanup(async () => { order.push('cleanup') }, async () => { order.push('publish'); throw new Error('Secret scan failed') }), /Secret scan/)
  assert.deepEqual(order, ['cleanup', 'publish'])
})
