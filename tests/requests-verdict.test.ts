import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestsVerdict } from '../scripts/requests-verdict.ts'

const clean = { status: 'clean', findings: [], canceledRequests: [] }
// Shape observed from Temple 2.0.34 on both lanes on 2026-11-30, with health made clean.
const observed = {
  workflow: 'passed',
  health: { scope: 'post-onboarding', dapp: clean, wallet: clean, unattributed: [] },
  observations: [
    { request: 'sign-raw', status: 'passed', signingType: null, signatureVerified: false, templeRewrapVerified: true },
    { request: 'sign-operation', status: 'passed', signingType: null, signatureVerified: true },
    { request: 'operation-rejected', status: 'rejected', error: { name: 'BeaconProtocolError', code: 'ABORTED_ERROR' } }
  ]
}

test('a RAW signature over rewrapped bytes is a contract finding, not a pass', () => {
  assert.equal(requestsVerdict(observed).status, 'workflow-passed-with-contract-findings')
  assert.equal(requestsVerdict(observed).observations[0]?.templeRewrapVerified, true)
  const exact = { ...observed, observations: [{ ...observed.observations[0], signatureVerified: true }, ...observed.observations.slice(1)] }
  assert.equal(requestsVerdict(exact).status, 'workflow-passed')
  const unattributed = [{ kind: 'page-error', detail: 'unknown origin' }]
  const withFinding = requestsVerdict({ ...exact, health: { ...exact.health, unattributed } })
  assert.equal(withFinding.status, 'workflow-passed-with-unattributed-findings')
  assert.deepEqual(withFinding.health?.unattributed, unattributed)
})

test('a broadcast operation fails the run even when the workflow claims to pass', () => {
  const broadcast = { ...observed, observations: [...observed.observations.slice(0, 2), { request: 'operation-rejected', status: 'passed', broadcastHash: 'oo1' }] }
  assert.throws(() => requestsVerdict(broadcast), /broadcast/)
})

test('a claimed pass must contain every request with its expected outcome', () => {
  assert.throws(() => requestsVerdict({ ...observed, observations: observed.observations.slice(0, 2) }), /every request/)
  const wrongCode = { ...observed, observations: [...observed.observations.slice(0, 2), { request: 'operation-rejected', status: 'rejected', error: { name: 'Error' } }] }
  assert.throws(() => requestsVerdict(wrongCode), /every request/)
})

test('health findings outrank contract findings and keep the run nonzero', () => {
  const dappErrors = { ...observed, health: { ...observed.health, dapp: { status: 'failed', findings: [{ kind: 'request-failed' }], canceledRequests: [] } } }
  assert.equal(requestsVerdict(dappErrors).status, 'workflow-passed-with-dapp-errors')
  assert.equal(requestsVerdict({ ...observed, workflow: 'failed', observations: [] }).status, 'failed')
})
