import assert from 'node:assert/strict'
import test from 'node:test'
import { beaconVerdict, type BeaconCheckSpec, type BeaconCheckStatus } from '../scripts/beacon-verdict.ts'
import { parseBeaconArgs } from '../scripts/run-beacon.ts'

const spec = (id: string, candidate: BeaconCheckStatus): BeaconCheckSpec =>
  ({ id, expected: { historical: 'fail', stable: 'fail', candidate, remote: 'pass' } })
const specs = [spec('a', 'fail'), spec('b', 'pass')]
const result = (id: string, status: BeaconCheckStatus) => ({ id, status, detail: id + ' ' + status })
const expectedMutations = [{ id: 'undo-a', kills: ['a'] }, { id: 'undo-b', kills: ['b'] }]
const killed = [
  { id: 'undo-a', applied: true, kills: [{ id: 'a', status: 'fail' as const }] },
  { id: 'undo-b', applied: true, kills: [{ id: 'b', status: 'fail' as const }] }
]
const remote = (overrides: Partial<Parameters<typeof beaconVerdict>[0]> = {}) => beaconVerdict({
  lane: 'remote', specs, results: [result('a', 'pass'), result('b', 'pass')], mutations: killed, expectedMutations, ...overrides
})

test('the remote lane passes only with every check passing and every mutant killed', () => {
  const verdict = remote()
  assert.equal(verdict.status, 'beacon-checks-as-expected')
  assert.deepEqual(verdict.reasons, [])
  assert.deepEqual(verdict.mutants, { total: 2, killed: 2 })
  assert.deepEqual(verdict.counts, { checks: 2, pass: 2, fail: 0, timeout: 0, notApplicable: 0 })
})

test('a failing, timed-out or skipped check on the remote lane is a regression', () => {
  for (const status of ['fail', 'timeout', 'not-applicable'] as const) {
    const verdict = remote({ results: [result('a', status), result('b', 'pass')] })
    assert.equal(verdict.status, 'beacon-regression')
    assert.match(verdict.reasons[0]!, /^a: expected pass, observed /)
  }
})

test('a surviving or stale mutant fails the controls', () => {
  const survived = remote({ mutations: [{ id: 'undo-a', applied: true, kills: [{ id: 'a', status: 'pass' }] }, killed[1]!] })
  assert.equal(survived.status, 'beacon-controls-failed')
  assert.deepEqual(survived.reasons, ['Mutation undo-a survived a (pass)'])
  assert.deepEqual(survived.mutants, { total: 2, killed: 1 })
  const timedOut = remote({ mutations: [{ id: 'undo-a', applied: true, kills: [{ id: 'a', status: 'timeout' }] }, killed[1]!] })
  assert.equal(timedOut.status, 'beacon-controls-failed')
  const stale = remote({ mutations: [{ id: 'undo-a', applied: false, detail: 'text found 0 times', kills: [] }, killed[1]!] })
  assert.equal(stale.status, 'beacon-controls-failed')
  assert.deepEqual(stale.reasons, ['Mutation undo-a is stale: text found 0 times'])
})

test('a check without a mutation control fails the controls', () => {
  const verdict = remote({ expectedMutations: [expectedMutations[0]!], mutations: [killed[0]!] })
  assert.equal(verdict.status, 'beacon-controls-failed')
  assert.deepEqual(verdict.reasons, ['No mutation control targets b'])
})

test('missing, duplicate and unknown results make the verdict incomplete', () => {
  assert.deepEqual(remote({ results: [result('a', 'pass')] }).reasons, ['No result for b'])
  assert.equal(remote({ results: [result('a', 'pass')] }).status, 'beacon-incomplete')
  assert.deepEqual(remote({ results: [result('a', 'pass'), result('a', 'pass'), result('b', 'pass')] }).reasons, ['2 results for a'])
  assert.deepEqual(remote({ results: [result('a', 'pass'), result('b', 'pass'), result('c', 'pass')] }).reasons, ['Result for unknown check c'])
  const { mutations: _dropped, ...withoutMutations } = { lane: 'remote' as const, specs, results: [result('a', 'pass'), result('b', 'pass')], mutations: killed, expectedMutations }
  assert.deepEqual(beaconVerdict(withoutMutations).reasons, ['Mutation controls were not run'])
  assert.deepEqual(remote({ mutations: [killed[0]!] }).reasons, ['Mutation control undo-b has 0 results'])
  assert.deepEqual(remote({ mutations: [...killed, { id: 'other', applied: true, kills: [] }] }).reasons, ['Result for unknown mutation other'])
  assert.deepEqual(remote({ mutations: [{ id: 'undo-a', applied: true, kills: [] }, killed[1]!] }).reasons, ['Mutation undo-a has no result for a'])
})

test('provenance problems make the verdict incomplete even when every check passes', () => {
  const verdict = remote({ provenanceProblems: ['beacon-core differs between the two pins'] })
  assert.equal(verdict.status, 'beacon-incomplete')
  assert.deepEqual(verdict.reasons, ['beacon-core differs between the two pins'])
})

test('a released lane must show the recorded outcomes, in both directions', () => {
  const candidate = (a: BeaconCheckStatus, b: BeaconCheckStatus) => beaconVerdict({ lane: 'candidate', specs, results: [result('a', a), result('b', b)], expectedMutations })
  assert.equal(candidate('fail', 'pass').status, 'beacon-checks-as-expected')
  const nowPasses = candidate('pass', 'pass')
  assert.equal(nowPasses.status, 'beacon-expectation-drift')
  assert.match(nowPasses.reasons[0]!, /^a: expected fail, observed pass/)
  assert.equal(candidate('fail', 'fail').status, 'beacon-expectation-drift')
  assert.equal(candidate('timeout', 'pass').status, 'beacon-expectation-drift')
  assert.equal(beaconVerdict({ lane: 'candidate', specs, results: [result('a', 'fail'), result('b', 'pass')], mutations: killed, expectedMutations }).status, 'beacon-incomplete')
})

test('a regression outranks failed controls, and incomplete outranks both', () => {
  const both = remote({ results: [result('a', 'fail'), result('b', 'pass')], mutations: [{ id: 'undo-a', applied: true, kills: [{ id: 'a', status: 'pass' }] }, killed[1]!] })
  assert.equal(both.status, 'beacon-regression')
  assert.equal(both.reasons.length, 2)
  assert.equal(remote({ results: [result('a', 'fail')] }).status, 'beacon-incomplete')
})

test('a known failure is listed, never counted as passed, and turns red once it passes', () => {
  const known = { ...spec('known', 'fail'), expected: { historical: 'not-applicable', stable: 'not-applicable', candidate: 'fail', remote: 'fail' }, knownFailure: { pull: 'https://example.org/pull/1', note: 'waits for the dApp' } } as const
  const withKnown = [...specs, known]
  const mutationsWithKnown = [...expectedMutations, { id: 'undo-known', kills: ['known'] }]
  const killedWithKnown = [...killed, { id: 'undo-known', applied: true, kills: [{ id: 'known', status: 'fail' as const }] }]
  const run = (status: BeaconCheckStatus) => beaconVerdict({
    lane: 'remote', specs: withKnown, results: [result('a', 'pass'), result('b', 'pass'), result('known', status)], mutations: killedWithKnown, expectedMutations: mutationsWithKnown
  })
  const failing = run('fail')
  assert.equal(failing.status, 'beacon-known-failures')
  assert.deepEqual(failing.reasons, [])
  assert.deepEqual(failing.knownFailures, [{ id: 'known', pull: 'https://example.org/pull/1', note: 'waits for the dApp', detail: 'known fail' }])
  assert.equal(failing.counts.pass, 2)
  assert.equal(failing.counts.fail, 1)
  const fixed = run('pass')
  assert.equal(fixed.status, 'beacon-expectation-drift')
  assert.deepEqual(fixed.reasons, ['known passes now: remove its known failure record (https://example.org/pull/1)'])
  assert.deepEqual(fixed.knownFailures, [])
  assert.equal(run('timeout').status, 'beacon-regression')
  assert.equal(run('not-applicable').status, 'beacon-regression')
  // A regression elsewhere is not hidden by a known failure.
  const other = beaconVerdict({ lane: 'remote', specs: withKnown, results: [result('a', 'fail'), result('b', 'pass'), result('known', 'fail')], mutations: killedWithKnown, expectedMutations: mutationsWithKnown })
  assert.equal(other.status, 'beacon-regression')
  assert.equal(other.knownFailures.length, 1)
  // The record applies to the remote lane only; a released lane is judged by its own recorded outcome.
  assert.equal(beaconVerdict({ lane: 'candidate', specs: withKnown, results: [result('a', 'fail'), result('b', 'pass'), result('known', 'fail')], expectedMutations: mutationsWithKnown }).status, 'beacon-checks-as-expected')
})

test('the remote lane may be expected to fail only with a known failure record', () => {
  const unexplained = { id: 'c', expected: { historical: 'fail', stable: 'fail', candidate: 'fail', remote: 'fail' } } as const
  const verdict = beaconVerdict({ lane: 'remote', specs: [unexplained], results: [result('c', 'fail')], mutations: [{ id: 'm', applied: true, kills: [{ id: 'c', status: 'fail' }] }], expectedMutations: [{ id: 'm', kills: ['c'] }] })
  assert.equal(verdict.status, 'beacon-incomplete')
  assert.deepEqual(verdict.reasons, ['c: the remote lane must be expected to pass, or to fail with a known failure record'])
  const contradictory = { id: 'c', expected: { historical: 'fail', stable: 'fail', candidate: 'fail', remote: 'pass' }, knownFailure: { pull: 'p', note: 'n' } } as const
  assert.equal(beaconVerdict({ lane: 'candidate', specs: [contradictory], results: [result('c', 'fail')] }).status, 'beacon-incomplete')
})

test('runner arguments name one mode, one lane and known checks', () => {
  assert.deepEqual(parseBeaconArgs(['acquire']), { mode: 'acquire' })
  assert.deepEqual(parseBeaconArgs(['regression', '--lane', 'remote']), { mode: 'regression', lane: 'remote', only: undefined, noMutations: false })
  assert.deepEqual(parseBeaconArgs(['regression', '--lane', 'stable', '--only', 'serializer.wire-format', '--no-mutations']),
    { mode: 'regression', lane: 'stable', only: ['serializer.wire-format'], noMutations: true })
  assert.throws(() => parseBeaconArgs(['regression']), /Use --lane/)
  assert.throws(() => parseBeaconArgs(['regression', '--lane', 'nightly']), /Unknown or incomplete option: --lane/)
  assert.throws(() => parseBeaconArgs(['regression', '--lane', 'remote', '--only', 'nope']), /Unknown check: nope/)
  assert.throws(() => parseBeaconArgs(['acquire', 'now']), /Use: run-beacon.ts/)
  assert.throws(() => parseBeaconArgs([]), /Use: run-beacon.ts/)
})
