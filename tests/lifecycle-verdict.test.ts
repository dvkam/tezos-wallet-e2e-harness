import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lifecycleVerdict, lifecycleSteps, templeLifecycleReport } from '../scripts/lifecycle-verdict.ts'
import { parseAmbientBaseline } from '../scripts/ambient-findings.ts'
import baseline from '../baseline.json' with { type: 'json' }

const clean = { status: 'clean', findings: [], canceledRequests: [] }
export function attempt(index: number) {
  return {
    attempt: index, workflow: 'passed', steps: [...lifecycleSteps],
    signingTypeContract: { expected: 'micheline', observed: 'micheline' },
    health: { scope: 'post-onboarding', dapp: clean, wallet: clean, unattributed: [] }
  }
}
const stats = { expected: 3, unexpected: 0, skipped: 0, flaky: 0 }
const digest = baseline.wallet.sha256
const check = (values: unknown, counts: unknown) => lifecycleVerdict(values, counts, digest)

test('a disconnect timeout leaves captured findings classified without passing the workflow', () => {
  const first = attempt(0)
  const finding = { kind: 'console-error', detail: 'No matching request found!' }
  const failed = { ...first, workflow: 'failed', steps: first.steps.slice(0, -1), health: {
    ...first.health, wallet: { ...clean, status: 'degraded', findings: [finding] }
  } }
  const report = templeLifecycleReport([failed], { ...stats, expected: 0, unexpected: 1 }, digest)
  assert.equal(report.status, 'diagnostic-failed')
  assert.equal(report.findings.protocol[0]?.finding, finding)
  assert.deepEqual(report.attempts, [failed])
})
test('requires three distinct complete attempts rather than trusting summary statistics', () => {
  const all = [attempt(0), attempt(1), attempt(2)]
  assert.equal(check(all, stats).status, 'workflow-passed')
  assert.throws(() => check(all.slice(0, 2), stats), /three/)
  assert.throws(() => check([all[0], all[0], all[2]], stats), /distinct/)
  assert.throws(() => check([{ ...all[0], steps: [] }, ...all.slice(1)], stats), /steps/)
  assert.throws(() => check(all, { ...stats, skipped: 1 }), /statistics/)
})
test('retains protocol success but cannot accept wallet health or response-contract failures', () => {
  const first = attempt(0)
  const walletFailure = { ...first, health: { ...first.health, wallet: { ...clean, status: 'degraded', findings: [{ detail: 'HTTP 429' }] } } }
  const result = check([walletFailure, attempt(1), attempt(2)], stats)
  assert.equal(result.workflow, 'passed')
  assert.equal(result.status, 'workflow-passed-with-wallet-findings')
  const contract = { ...first, signingTypeContract: { expected: 'micheline', observed: null } }
  assert.equal(check([contract, attempt(1), attempt(2)], stats).status, 'workflow-passed-with-contract-findings')
  const dappFailure = {
    ...first,
    signingTypeContract: { expected: 'micheline', observed: null },
    health: {
      scope: 'post-onboarding',
      unattributed: [],
      dapp: { ...clean, status: 'failed', findings: [{ detail: 'pageerror' }] },
      wallet: { ...clean, status: 'degraded', findings: [{ detail: 'HTTP 429' }] }
    }
  }
  assert.equal(check([dappFailure, attempt(1), attempt(2)], stats).status, 'workflow-passed-with-dapp-errors')
  assert.throws(() => check([{ ...walletFailure, health: { ...walletFailure.health, wallet: { ...walletFailure.health.wallet, status: 'clean' } } }, attempt(1), attempt(2)], stats), /disagrees/)
})

test('matches exact wallet findings without dropping raw evidence', () => {
  const first = attempt(0)
  const endpoint = 'https://share.templewallet.com/v1/referrals-count'
  const http = { kind: 'http-error', detail: '400', method: 'GET', endpoint }
  const duplicate = { kind: 'console-error', detail: 'Failed to load resource: the server responded with a status of 400 ()', endpoint }
  const protocol = { kind: 'console-error', detail: 'No matching request found!', endpoint }
  const values = (wallet: unknown[], dapp: unknown[] = []) => [{ ...first, health: {
    ...first.health,
    wallet: { ...clean, status: wallet.length ? 'degraded' : 'clean', findings: wallet },
    dapp: { ...clean, status: dapp.length ? 'failed' : 'clean', findings: dapp }
  } }, attempt(1), attempt(2)]
  const result = check(values([http, duplicate]), stats)
  assert.equal(result.status, 'workflow-passed')
  assert.deepEqual(result.findings.ambientService.map(entry => [entry.finding, entry.baselined]), [[http, true], [duplicate, true]])
  assert.deepEqual(result.attempts[0]?.health.wallet.findings, [http, duplicate])
  const newFinding = check(values([{ ...http, detail: '401' }]), stats)
  assert.equal(newFinding.status, 'workflow-passed-with-wallet-findings')
  assert.equal(newFinding.findings.ambientService[0]?.baselined, false)
  assert.notEqual(check(values([duplicate]), stats).status, 'workflow-passed')
  assert.notEqual(check(values([{ ...http, method: 'POST' }]), stats).status, 'workflow-passed')
  assert.equal(check(values([http], [http]), stats).status, 'workflow-passed-with-dapp-errors')
  assert.equal(check(values([http, protocol]), stats).findings.protocol[0]?.finding, protocol)
  assert.throws(() => parseAmbientBaseline([{ wallet: 'temple', artifactSha256: digest, evidence: 'test', rules: [protocol] }]))
  const changed = lifecycleVerdict(values([http]), stats, 'a'.repeat(64))
  assert.equal(changed.findings.ambientService[0]?.baselined, false)
  assert.notEqual(changed.status, 'workflow-passed')
  assert.equal(lifecycleVerdict(values([]), stats, 'a'.repeat(64)).status, 'workflow-passed-without-ambient-baseline')
})
