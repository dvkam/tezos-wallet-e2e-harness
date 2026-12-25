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

// Reports temple-network-HApMKL and temple-transfer-vkk8Dg failed on a loaded host after 5 s with an empty
// confirmation page. Every wait on a Temple page now names its timeout.
test('no Temple spec waits on a wallet page with the five second assertion default', () => {
  const files = readdirSync('e2e', { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.ts') && path.basename(name).startsWith('temple'))
  for (const name of files) {
    const source = readFileSync(path.join('e2e', name), 'utf8')
    const bare = source.split('\n').filter(line => /\.(toContainText\([^,)]*\)|toBeEnabled\(\)|toBeVisible\(\)|toHave(?:Count|Text)\([^,)]*\))\s*$/.test(line.replace(/\s*\}?\s*$/, '')))
    assert.deepEqual(bare.map(line => line.trim()), [], name)
  }
  // As long as the lifecycle run allows. A longer wait would hide a wallet that got slow.
  assert.match(readFileSync('e2e/temple-browser.ts', 'utf8'), /^export const walletWait = 20_000$/m)
})
