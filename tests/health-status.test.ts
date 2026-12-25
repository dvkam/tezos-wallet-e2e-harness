import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boundedTransferVerdict } from '../scripts/bounded-transfer-verdict.ts'
import { templeHealthStatus } from '../scripts/health-status.ts'
import { templeLifecycleReport, lifecycleSteps } from '../scripts/lifecycle-verdict.ts'
import { sandboxVerdict } from '../scripts/sandbox-verdict.ts'
import baseline from '../baseline.json' with { type: 'json' }
import fixture from '../fixtures/account.json' with { type: 'json' }

const digest = baseline.wallet.sha256
const clean = { status: 'clean', findings: [] as unknown[], canceledRequests: [] }
const referral = 'https://share.templewallet.com/v1/referrals-count'
const reviewed = { kind: 'http-error', detail: '400', method: 'GET', endpoint: referral }
const echo = { kind: 'console-error', detail: 'Failed to load resource: the server responded with a status of 400 ()', endpoint: referral }
const unreviewed = { kind: 'http-error', detail: '404', method: 'GET', endpoint: 'https://share.templewallet.com/v1/verify' }
const favicon = { kind: 'request-failed', detail: 'net::ERR_FILE_NOT_FOUND', method: 'GET', endpoint: 'null/favicon.png' }
const health = (wallet: unknown[], dapp: unknown[] = [], unattributed: unknown[] = []) => ({
  scope: 'post-onboarding', unattributed,
  dapp: { ...clean, status: dapp.length ? 'failed' : 'clean', findings: dapp },
  wallet: { ...clean, status: wallet.length ? 'degraded' : 'clean', findings: wallet }
})
const network = (wallet: unknown[], dapp: unknown[] = [], unattributed: unknown[] = []) =>
  ({ workflow: 'passed', transfer: 'not-run', health: health(wallet, dapp, unattributed) })

test('a network or transfer run passes with reviewed ambient findings and keeps them in the evidence', () => {
  const evidence = network([reviewed, echo])
  const result = sandboxVerdict(evidence, 'network', digest)
  assert.equal(result.status, 'workflow-passed')
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(result.blocking, [])
  assert.deepEqual(result.health, evidence.health)
  assert.equal(result.health?.wallet.status, 'degraded')
  assert.deepEqual(result.findings.ambientService.map(entry => [entry.finding, entry.baselined]), [[reviewed, true], [echo, true]])
  const transfer = sandboxVerdict({ ...evidence, transfer: 'passed' }, 'transfer', digest)
  assert.equal(transfer.status, 'workflow-passed')
})

test('a finding outside the reviewed baseline still blocks and is named with its count', () => {
  const result = sandboxVerdict(network([reviewed, unreviewed, unreviewed, favicon]), 'network', digest)
  assert.equal(result.status, 'workflow-passed-with-wallet-findings')
  assert.deepEqual(result.blocking, [
    { class: 'wallet-request-handling', count: 1, attempts: [0] },
    { class: 'ambient-service-unbaselined', count: 2, attempts: [0] }
  ])
  assert.deepEqual(result.reasons, ['Wallet request-handling findings: 1 in attempt 0', 'Unbaselined ambient service findings: 2 in attempt 0'])
  // The same request from the dApp is a dApp finding. A reviewed wallet rule cannot cover it.
  assert.equal(sandboxVerdict(network([], [reviewed]), 'network', digest).status, 'workflow-passed-with-dapp-errors')
  assert.equal(sandboxVerdict(network([reviewed], [], [{ kind: 'page-error', detail: 'third origin' }]), 'network', digest).status, 'workflow-passed-with-unattributed-findings')
  assert.equal(sandboxVerdict(network([{ kind: 'console-error', detail: 'No matching request found!' }]), 'network', digest).blocking[0]?.class, 'wallet-protocol')
  assert.equal(sandboxVerdict(network([{ ...reviewed, method: 'POST' }]), 'network', digest).status, 'workflow-passed-with-wallet-findings')
  assert.equal(sandboxVerdict({ ...network([reviewed]), workflow: 'failed' }, 'network', digest).status, 'failed')
})

test('an artifact without a reviewed baseline cannot pass, even with clean health', () => {
  for (const artifact of [undefined, 'a'.repeat(64), 'not a digest']) {
    const result = sandboxVerdict(network([]), 'network', artifact)
    assert.equal(result.status, 'workflow-passed-without-ambient-baseline')
    assert.deepEqual(result.reasons, ['No reviewed ambient baseline matches the wallet artifact'])
  }
  assert.equal(sandboxVerdict(network([reviewed]), 'network', 'a'.repeat(64)).status, 'workflow-passed-with-wallet-findings')
})

test('network, transfer and lifecycle classify the same health the same way', () => {
  const attempt = (index: number, wallet: unknown[]) => ({
    attempt: index, workflow: 'passed', steps: [...lifecycleSteps],
    account: { address: fixture.address, publicKey: fixture.publicKey, network: 'mainnet' },
    signed: { requestedPayload: fixture.payload, response: { signature: 'edsigu4QgRjMBRfXuoMVfXDpM8uoQcBaNnjRzeAwpbNCAsKjBKkMrFu6WLud8dATuCmffABZJdT8VvnNbUFWtR2bVuty9mSPN7k', signingType: 'micheline' } },
    signingTypeContract: { expected: 'micheline', observed: 'micheline' }, health: health(wallet)
  })
  const stats = { expected: 3, unexpected: 0, skipped: 0, flaky: 0 }
  for (const wallet of [[], [reviewed, echo], [unreviewed], [favicon], [reviewed, favicon, unreviewed], [echo]]) {
    const lifecycle = templeLifecycleReport([attempt(0, wallet), attempt(1, []), attempt(2, [])], stats, digest)
    const sandbox = sandboxVerdict(network(wallet), 'network', digest)
    assert.equal(sandbox.status, lifecycle.status, JSON.stringify(wallet))
    assert.deepEqual(sandbox.reasons, lifecycle.reasons)
    assert.deepEqual(templeHealthStatus(health(wallet), digest).findings, { ...lifecycle.findings, protocol: lifecycle.findings.protocol })
  }
})

test('a bounded transfer follows the same rules and never trusts a degraded side without findings', () => {
  const applied = (wallet: unknown) => ({
    mode: 'live', workflow: 'passed', rpc: 'verified', transfer: 'applied',
    confirmation: { hash: 'hash', block: 'block', predecessor: 'predecessor' },
    health: { dapp: { status: 'clean', findings: [] }, wallet, unattributed: [] }
  })
  assert.equal(boundedTransferVerdict(applied({ status: 'degraded', findings: [reviewed, echo] }), digest).status, 'workflow-passed')
  const blocked = boundedTransferVerdict(applied({ status: 'degraded', findings: [reviewed, unreviewed] }), digest)
  assert.equal(blocked.status, 'workflow-passed-with-wallet-findings')
  assert.deepEqual(blocked.reasons, ['Unbaselined ambient service findings: 1 in attempt 0'])
  assert.equal(blocked.transfer, 'applied')
  const unexplained = boundedTransferVerdict(applied({ status: 'degraded' }), digest)
  assert.equal(unexplained.status, 'workflow-passed-with-wallet-findings')
  assert.deepEqual(unexplained.reasons, ['Wallet health is not clean and records no findings'])
  assert.equal(boundedTransferVerdict(applied({ status: 'clean', findings: [] })).status, 'workflow-passed-without-ambient-baseline')
  assert.equal(boundedTransferVerdict({ ...applied({ status: 'clean', findings: [] }), workflow: 'failed' }, digest).status, 'failed')
})
