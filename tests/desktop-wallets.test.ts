import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { desktopProfile } from '../e2e/desktop/profiles.ts'
import { desktopWalletLabels, desktopWalletName, desktopWalletNames, isDesktopWallet } from '../lib/desktop-wallets.ts'
import { desktopPins } from '../scripts/desktop-verdict.ts'
import { releaseRows } from '../scripts/release-verdict.ts'

const read = (file: string) => readFileSync(file, 'utf8')
const scripts: Record<string, string> = JSON.parse(read('package.json')).scripts

test('the desktop wallets are Maroni and Amami and nothing answers to Umami', () => {
  assert.deepEqual([...desktopWalletNames], ['maroni', 'amami'])
  assert.deepEqual(desktopWalletLabels, { maroni: 'Maroni', amami: 'Amami' })
  assert.equal(desktopWalletName('amami'), 'amami')
  for (const value of ['umami', 'umami-fork', 'Maroni', '', undefined, null]) {
    assert.equal(isDesktopWallet(value), false)
    assert.throws(() => desktopWalletName(value), /Expected a desktop wallet/)
  }
  for (const name of Object.keys(scripts)) assert.doesNotMatch(name + ' ' + scripts[name], /umami/i)
  for (const file of ['fixtures/umami.json', 'fixtures/umami-fork.json', 'fixtures/maroni-fork.json']) {
    assert.equal(existsSync(file), false, file + ' must stay removed')
  }
})

for (const wallet of desktopWalletNames) {
  test(wallet + ' is one registry entry: pin, profile, thin specs, commands and release rows', () => {
    const pin = desktopPins[wallet]
    assert.equal(pin.name, desktopWalletLabels[wallet])
    assert.equal(pin.package, wallet)
    assert.equal(pin.deepLinkScheme, wallet)
    assert.equal(pin.archive, wallet + '_' + pin.version + '_amd64.deb')
    assert.ok(pin.source.endsWith('/tree/' + pin.sourceCommit))
    assert.ok(pin.executable.startsWith('opt/' + pin.name + '/'))
    // The workflows and the adapter are shared. A wallet's spec files only name the wallet.
    assert.equal(read('e2e/desktop/' + wallet + '.spec.ts'),
      "import { defineDesktopLifecycle } from './lifecycle.ts'\n\ndefineDesktopLifecycle('" + wallet + "')\n")
    assert.equal(read('e2e/desktop/' + wallet + '-tezbox.spec.ts'),
      "import { defineDesktopTezboxTransfer } from './tezbox-transfer.ts'\n\ndefineDesktopTezboxTransfer('" + wallet + "')\n")
    const profile = desktopProfile(wallet)
    for (const action of ['onboard', 'permissionDialog', 'signDialog', 'operationDialog', 'allowPermission', 'dismiss',
      'enterSigningPassword', 'sign', 'unlockOperation', 'addAndSelectNetwork'] as const) {
      assert.equal(typeof profile[action], 'function', wallet + ' profile lacks ' + action)
    }
    assert.deepEqual({
      acquire: scripts[wallet + ':acquire'], verify: scripts[wallet + ':verify'],
      lifecycle: scripts[wallet + ':lifecycle'], tezbox: scripts[wallet + ':tezbox']
    }, {
      acquire: 'python3 scripts/desktop_artifact.py --wallet ' + wallet + ' --acquire',
      verify: 'node scripts/desktop-artifact.mjs --wallet ' + wallet,
      lifecycle: 'node scripts/run-adapter.ts ' + wallet,
      tezbox: 'node scripts/run-adapter.ts ' + wallet + '-tezbox'
    })
    const hash = 'a'.repeat(64)
    const graph = { manifestSha256: hash, lockSha256: hash, installedSha256: hash }
    const rows = releaseRows({
      harnessCommit: 'a'.repeat(40), sourceSha256: hash, adapterSourceSha256: { kukai: hash, maroni: hash, amami: hash },
      pinnedWallet: { name: 'Temple', version: '1', sha256: hash },
      storeWallet: { name: 'Temple', version: '1', extensionId: 'a'.repeat(32) },
      targets: [{ id: 'linux', os: { type: 'Linux', release: '6', architecture: 'x64' }, node: 'v24', npm: '11',
        chromium: 'Chromium', storeBrowser: 'Chrome', kukaiFilesSha256: hash, graphs: { stable: graph, candidate: graph } }]
    }).filter(row => row.wallet === wallet)
    assert.deepEqual(rows.map(row => row.id).filter(id => id.includes('/stable/')),
      ['lifecycle', 'transfer', 'shadownet-transfer', 'walletconnect', 'postmessage'].map(name => 'linux/stable/' + wallet + '/' + name))
    for (const row of rows) assert.equal(row.inputs.wallet.name, pin.name)
  })
}

test('the two pins are different wallets from different sources', () => {
  const { maroni, amami } = desktopPins
  assert.notEqual(maroni.sha256, amami.sha256)
  assert.notEqual(maroni.sourceCommit, amami.sourceCommit)
  assert.match(maroni.source, /^https:\/\/github\.com\/dvkam\/maroni\/tree\//)
  assert.match(amami.source, /^https:\/\/github\.com\/melon-dog\/amami\/tree\//)
  assert.equal(amami.sha256, 'c4d86537efeefebfb684954d4a1f63361ec4188e66b239d43706bcf1ccefa5ef')
  assert.equal(maroni.sha256, '4c7643e38b60307b73fce3ae5cbe0f7dcac8cf1e4c0fb0bb28f09333f0c4b0b7')
})

test('the desktop wallet sources drive each wallet through locators, not through a wallet automation API', () => {
  // docs/desktop-wallets.md records why. Maroni exposes window.maroniApi and Amami has nothing like it.
  for (const file of ['e2e/desktop/profiles.ts', 'e2e/desktop/driver.ts', 'e2e/desktop/lifecycle.ts', 'e2e/desktop/tezbox-transfer.ts',
    'e2e/adapters/desktop-adapter.ts']) {
    assert.doesNotMatch(read(file), /maroniApi|umamiApi|amamiApi/, file)
  }
})

test('a Tezbox workflow failure is reported before any cleanup failure, never replaced by one', () => {
  const workflow = read('e2e/desktop/tezbox-transfer.ts')
  assert.match(workflow, /failure = phase \+ ': ' \+ redact\(String\(error\)\)/)
  assert.match(workflow, /\.\.\.\(failure \? \{ error: failure \} : \{\}\)/)
  assert.match(workflow, /throw new Error\(\[\.\.\.\(failure \? \[failure\] : \[\]\), \.\.\.cleanupErrors\.map\(error => 'cleanup: ' \+ error\)\]\.join\('; '\)\)/)
  // The driver names every cleanup step that failed in the one message callers print.
  assert.match(read('e2e/desktop/driver.ts'), /label \+ ' cleanup failed: ' \+ errors\.map\(error => redact\(String\(error\)\)\)\.join\('; '\)/)
})
