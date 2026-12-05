import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pickerVerdict } from '../scripts/picker-verdict.ts'

const unpacked = {
  distribution: 'release-archive-unpacked', browserChannel: 'playwright-chromium', browserVersion: '1',
  extensionId: 'a'.repeat(32), extensionVersion: '2.0.34', workflow: 'passed',
  signing: { signatureVerified: true, changedPayloadVerified: false, response: { signingType: 'micheline' } },
  health: { dapp: { status: 'clean' }, wallet: { status: 'clean' }, unattributed: [] }
}

test('picker verdict requires an exact signature and a failing changed-payload control', () => {
  assert.equal(pickerVerdict(unpacked).status, 'workflow-passed')
  assert.throws(() => pickerVerdict({
    ...unpacked, signing: { ...unpacked.signing, changedPayloadVerified: true }
  }), /Incomplete/)
})

test('the official extension ID alone does not prove Store distribution', () => {
  const store = { ...unpacked, distribution: 'store-installed', extensionId: 'ookjlbkiijinhpmnjffcofjonbfbgaoc' }
  assert.throws(() => pickerVerdict(store), /Store installation was not proven/)
  assert.equal(pickerVerdict({ ...store, storeProvenanceVerified: true }).status, 'workflow-passed')
  assert.equal(pickerVerdict({
    ...unpacked, health: { ...unpacked.health, wallet: { status: 'degraded' } }
  }).status, 'workflow-passed-with-wallet-findings')
})
