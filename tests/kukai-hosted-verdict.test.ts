import assert from 'node:assert/strict'
import { test } from 'node:test'
import blake from 'blakejs'
import bs58check from 'bs58check'
import nacl from 'tweetnacl'
import { cleanKukaiAttempts, completeStats } from '../formal/kukai-fixture.ts'
import { deriveAddress } from '../lib/oracle.ts'
import { kukaiHostedVerdict } from '../scripts/kukai-hosted-verdict.ts'
import { kukaiVerdict } from '../scripts/kukai-verdict.ts'

const stats = { ...completeStats, expected: 1 }
function hostedAttempt() {
  const { artifact: _artifact, ...attempt } = cleanKukaiAttempts()[0]
  const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1))
  const publicKey = bs58check.encode(Uint8Array.of(13, 15, 37, 217, ...key.publicKey))
  const sig = nacl.sign.detached(blake.blake2b(Buffer.from(attempt.signed.requestedPayload, 'hex'), undefined, 32), key.secretKey)
  attempt.account = { address: deriveAddress(publicKey), publicKey, network: 'mainnet' }
  attempt.signed.response.signature = bs58check.encode(Uint8Array.of(9, 245, 205, 134, 18, ...sig))
  return {
    ...attempt, distribution: 'hosted',
    steps: ['onboarded disposable unfunded account', ...attempt.steps.slice(1)],
    deployment: {
      origin: 'https://wallet.kukai.app',
      observedAt: '2026-12-05T00:00:00.000Z',
      embeddedBeaconSdk: null,
      resources: [{ path: '/main.example.js', type: 'script', sha256: 'a'.repeat(64) }]
    }
  }
}

test('requires separate hosted evidence with a dated, observable deployment and one fresh attempt', () => {
  const attempt = hostedAttempt()
  assert.deepEqual(kukaiHostedVerdict([attempt], stats), {
    workflow: 'passed', status: 'workflow-passed', deployment: attempt.deployment, reasons: []
  })
  assert.equal(kukaiHostedVerdict([attempt], { ...stats, flaky: 1 }).status, 'diagnostic-failed')
  assert.equal(kukaiHostedVerdict([cleanKukaiAttempts()[0]], stats).status, 'diagnostic-failed')
  assert.equal(kukaiVerdict([attempt], stats).status, 'diagnostic-failed')
  assert.equal(kukaiHostedVerdict([{ ...attempt, deployment: { ...attempt.deployment, resources: [] } }], stats).status, 'diagnostic-failed')
})

test('hosted evidence does not treat a protocol pass with wallet health findings as clean', () => {
  const attempt = hostedAttempt()
  attempt.health.wallet.status = 'degraded'
  attempt.health.wallet.findings.push({ kind: 'console-error', detail: 'wallet control' })
  assert.equal(kukaiHostedVerdict([attempt], stats).status, 'workflow-passed-with-wallet-findings')
  attempt.signed.response.signature = 'invalid'
  assert.equal(kukaiHostedVerdict([attempt], stats).status, 'diagnostic-failed')
})
