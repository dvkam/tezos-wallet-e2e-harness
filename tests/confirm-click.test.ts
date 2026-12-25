import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

// The browser proof lives in tests/confirm-click.browser.ts. This keeps the racy wait from returning.
test('every Temple confirmation uses the delivery-checked click', () => {
  const files = readdirSync('e2e', { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.ts') && path.basename(name).startsWith('temple'))
  assert.ok(files.length >= 8, 'Expected the Temple adapter and specs')
  let confirmations = 0
  for (const name of files) {
    const source = readFileSync(path.join('e2e', name), 'utf8')
    assert.ok(!source.includes("waitForEvent('close')"), name + ' waits for a close beside a plain click')
    confirmations += source.split('clickUntilClosed(').length - 1
  }
  assert.equal(confirmations, 9)
})
