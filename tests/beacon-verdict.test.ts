import assert from 'node:assert/strict'
import test from 'node:test'
import {
  beaconExitCode, beaconVerdict, compareUncaught, matchesOutcome, matchesProblems,
  type BeaconCheckResult, type BeaconCheckSpec, type BeaconCheckStatus, type BeaconMutationResult, type BeaconOutcome
} from '../scripts/beacon-verdict.ts'

const pass: BeaconOutcome = { status: 'pass' }
const fails = (...problems: (string | RegExp)[]): BeaconOutcome => ({ status: 'fail', problems })
const spec = (id: string, candidate: BeaconOutcome): BeaconCheckSpec => ({
  id, outcomes: { historical: fails('old reason for ' + id), stable: fails('old reason for ' + id), candidate, remote: pass }
})
const specs = [spec('a', fails('the account is on two networks', /login retried after \d+ ms/)), spec('b', pass)]
const result = (id: string, status: BeaconCheckStatus, detail = 'ok'): BeaconCheckResult => ({ id, status, detail })
const recordedA = 'the account is on two networks; login retried after 12 ms'
const expectedMutations = [{ id: 'undo-a', kills: [{ id: 'a', problems: ['a notices the edit'] }] }, { id: 'undo-b', kills: [{ id: 'b', problems: [/b took \d+ ms/] }] }]
const kill = (id: string, target: string, status: BeaconCheckStatus, detail: string): BeaconMutationResult => ({ id, applied: true, kills: [{ id: target, status, detail }] })
const killed = [kill('undo-a', 'a', 'fail', 'a notices the edit'), kill('undo-b', 'b', 'fail', 'b took 31 ms')]
const remote = (overrides: Partial<Parameters<typeof beaconVerdict>[0]> = {}) => beaconVerdict({
  lane: 'remote', specs, results: [result('a', 'pass'), result('b', 'pass')], mutations: killed, expectedMutations, ...overrides
})
const candidate = (a: BeaconCheckResult, b: BeaconCheckResult = result('b', 'pass')) => beaconVerdict({ lane: 'candidate', specs, results: [a, b], expectedMutations })

test('a detail matches only the recorded problems, all of them, in order', () => {
  const problems = ['the account is on two networks', /login retried after \d+ ms/]
  assert.equal(matchesProblems(recordedA, problems), true)
  assert.equal(matchesProblems('the account is on two networks', problems), false)
  assert.equal(matchesProblems('login retried after 12 ms; the account is on two networks', problems), false)
  assert.equal(matchesProblems(recordedA + '; the dApp did not switch', problems), false)
  assert.equal(matchesProblems('before; ' + recordedA, problems), false)
  assert.equal(matchesProblems('the account is on two networks; login retried after twelve ms', problems), false)
  assert.equal(matchesProblems('The check threw: Peer exited with code 1', problems), false)
  assert.equal(matchesProblems('anything', []), false)
  // Text is taken literally: a dot or a bracket in a recorded problem is not a wildcard.
  assert.equal(matchesProblems('update() failed (1.5)', ['update() failed (1.5)']), true)
  assert.equal(matchesProblems('update() failed (125)', ['update() failed (1.5)']), false)
  assert.equal(matchesOutcome({ status: 'not-applicable', detail: 'This version has no transport' }, { status: 'not-applicable', detail: 'This version has no transport' }), true)
  assert.equal(matchesOutcome({ status: 'not-applicable', detail: 'The export is gone' }, { status: 'not-applicable', detail: 'This version has no transport' }), false)
  assert.equal(matchesOutcome({ status: 'timeout', detail: 'The check did not finish within 240000 ms' }, { status: 'timeout', reason: 'This version works in quadratic time.' }), true)
  assert.equal(matchesOutcome({ status: 'error', detail: 'x' }, { status: 'timeout', reason: 'This version works in quadratic time.' }), false)
})

test('an uncaught error matches its record only in full', () => {
  const line = 'Wallet: unhandled rejection: TypeError: fetch failed'
  assert.deepEqual(compareUncaught([line], [line]), { unexpected: [], missing: [] })
  assert.deepEqual(compareUncaught([line, line], [line]), { unexpected: [], missing: [] })
  // A record is not a substring: a longer or shorter line is another error.
  for (const other of [line + ' (from @ecadlabs/beacon-wallet/dist/cjs/client/WalletClient.js:1:2)', 'x ' + line, line.slice(0, -1), 'dApp: unhandled rejection: TypeError: fetch failed']) {
    assert.deepEqual(compareUncaught([other], [line]), { unexpected: [other], missing: [line] }, other)
  }
  // A pattern is anchored at both ends, and its alternatives stay inside it.
  const pattern = /Wallet: unhandled rejection: Error: gave up after \d+ ms|dApp: uncaught exception: RangeError: \d+/
  assert.deepEqual(compareUncaught(['Wallet: unhandled rejection: Error: gave up after 5012 ms'], [pattern]), { unexpected: [], missing: [] })
  assert.deepEqual(compareUncaught(['dApp: uncaught exception: RangeError: 7'], [pattern]), { unexpected: [], missing: [] })
  for (const other of ['Wallet: unhandled rejection: Error: gave up after 5012 ms and more', 'again: Wallet: unhandled rejection: Error: gave up after 5012 ms', 'dApp: uncaught exception: RangeError: 7 (twice)']) {
    assert.deepEqual(compareUncaught([other], [pattern]), { unexpected: [other], missing: [String(pattern)] }, other)
  }
  assert.deepEqual(compareUncaught([], [line]), { unexpected: [], missing: [line] })
  assert.deepEqual(compareUncaught([line], []), { unexpected: [line], missing: [] })
})

test('the remote lane passes only with every check passing and every mutant killed for its reason', () => {
  const verdict = remote()
  assert.equal(verdict.status, 'beacon-checks-as-expected')
  assert.deepEqual(verdict.reasons, [])
  assert.deepEqual(verdict.mutants, { total: 2, killed: 2, withoutControl: [] })
  assert.deepEqual(verdict.counts, { checks: 2, pass: 2, fail: 0, timeout: 0, notApplicable: 0, error: 0 })
})

test('a failing, timed-out or skipped check on the remote lane is a regression', () => {
  for (const status of ['fail', 'timeout', 'not-applicable'] as const) {
    const verdict = remote({ results: [result('a', status, 'why'), result('b', 'pass')] })
    assert.equal(verdict.status, 'beacon-regression')
    assert.equal(verdict.reasons[0], 'a: expected pass, observed ' + status + ' (why)')
  }
})

test('a check that threw or left no result is never an expected outcome on any lane', () => {
  const thrown = result('a', 'error', 'The check threw: Peer exited with code 1')
  for (const lane of ['remote', 'candidate', 'stable', 'historical'] as const) {
    const other = lane === 'stable' || lane === 'historical' ? result('b', 'fail', 'old reason for b') : result('b', 'pass')
    const verdict = beaconVerdict({ lane, specs, results: [thrown, other], ...(lane === 'remote' ? { mutations: killed } : {}), expectedMutations })
    assert.equal(verdict.status, 'beacon-incomplete', lane)
    assert.deepEqual(verdict.reasons, ['a did not produce a result: The check threw: Peer exited with code 1'], lane)
    assert.equal(verdict.counts.error, 1)
  }
  // Also where a failure is recorded: a crash does not stand in for it.
  assert.equal(candidate(result('a', 'fail', 'The check threw: Peer exited with code 1')).status, 'beacon-expectation-drift')
})

test('a released lane must fail for the recorded reason', () => {
  assert.equal(candidate(result('a', 'fail', recordedA)).status, 'beacon-checks-as-expected')
  const other = candidate(result('a', 'fail', 'pairing failed: Error: The dApp produced no WalletConnect URI'))
  assert.equal(other.status, 'beacon-expectation-drift')
  assert.deepEqual(other.reasons, ['a: fail for another reason than recorded (pairing failed: Error: The dApp produced no WalletConnect URI)'])
  const nowPasses = candidate(result('a', 'pass'))
  assert.equal(nowPasses.status, 'beacon-expectation-drift')
  assert.equal(nowPasses.reasons[0], 'a: expected fail, observed pass (ok)')
  assert.equal(candidate(result('a', 'fail', recordedA), result('b', 'fail', 'new')).status, 'beacon-expectation-drift')
  assert.equal(candidate(result('a', 'timeout', 'The check did not finish within 180000 ms')).status, 'beacon-expectation-drift')
  assert.equal(beaconVerdict({ lane: 'candidate', specs, results: [result('a', 'fail', recordedA), result('b', 'pass')], mutations: killed, expectedMutations }).status, 'beacon-incomplete')
})

test('a timeout or "not applicable" counts only where it is recorded, with its reason', () => {
  const slow: BeaconCheckSpec = { id: 's', outcomes: { historical: { status: 'timeout', reason: 'This version encodes in quadratic time.' }, stable: { status: 'not-applicable', detail: 'This version has no transport' }, candidate: fails('x'), remote: pass } }
  const run = (lane: 'historical' | 'stable', status: BeaconCheckStatus, detail: string) => beaconVerdict({ lane, specs: [slow], results: [result('s', status, detail)] }).status
  assert.equal(run('historical', 'timeout', 'The check did not finish within 240000 ms'), 'beacon-checks-as-expected')
  assert.equal(run('historical', 'fail', 'x'), 'beacon-expectation-drift')
  assert.equal(run('stable', 'not-applicable', 'This version has no transport'), 'beacon-checks-as-expected')
  assert.equal(run('stable', 'not-applicable', 'The wallet package exports no transport'), 'beacon-expectation-drift')
  assert.equal(run('stable', 'timeout', 'The check did not finish within 240000 ms'), 'beacon-expectation-drift')
  const unexplained: BeaconCheckSpec = { id: 'u', outcomes: { historical: { status: 'timeout', reason: '' }, stable: { status: 'not-applicable', detail: 'n/a' }, candidate: { status: 'fail', problems: [] }, remote: pass } }
  assert.deepEqual(beaconVerdict({ lane: 'candidate', specs: [unexplained], results: [result('u', 'fail', 'x')] }).reasons.slice(0, 3), [
    'u: the recorded timeout on historical has no reason', 'u: "not applicable" on stable has no reason', 'u: the recorded failure on candidate names no problem'
  ])
})

test('a mutant is killed only when the check fails for the reason its control names', () => {
  const otherReason = remote({ mutations: [kill('undo-a', 'a', 'fail', 'pairing failed: Timeout'), killed[1]!] })
  assert.equal(otherReason.status, 'beacon-controls-failed')
  assert.deepEqual(otherReason.reasons, ['Mutation undo-a made a fail for another reason than its control names (pairing failed: Timeout)'])
  assert.deepEqual(otherReason.mutants, { total: 2, killed: 1, withoutControl: [] })
  const survived = remote({ mutations: [kill('undo-a', 'a', 'pass', 'ok'), killed[1]!] })
  assert.equal(survived.status, 'beacon-controls-failed')
  assert.deepEqual(survived.reasons, ['Mutation undo-a survived a (pass)'])
  assert.equal(remote({ mutations: [kill('undo-a', 'a', 'timeout', 'The check did not finish'), killed[1]!] }).status, 'beacon-controls-failed')
  const crashed = remote({ mutations: [kill('undo-a', 'a', 'error', 'The check threw: Peer exited with code 1'), killed[1]!] })
  assert.equal(crashed.status, 'beacon-incomplete')
  assert.deepEqual(crashed.reasons, ['Mutation undo-a: a did not produce a result: The check threw: Peer exited with code 1'])
  assert.equal(crashed.mutants!.killed, 1)
  const stale = remote({ mutations: [{ id: 'undo-a', applied: false, detail: 'text found 0 times', kills: [] }, killed[1]!] })
  assert.equal(stale.status, 'beacon-controls-failed')
  assert.deepEqual(stale.reasons, ['Mutation undo-a is stale: text found 0 times'])
})

test('a mutant that leaves an uncaught error its control does not name is no clean kill', () => {
  const withErrors = (...peerErrors: string[]): BeaconMutationResult => ({ id: 'undo-a', applied: true, kills: [{ id: 'a', status: 'fail', detail: 'a notices the edit', peerErrors }] })
  const other = remote({ mutations: [withErrors('dApp: unhandled rejection: Error: x', 'dApp: unhandled rejection: Error: x'), killed[1]!] })
  assert.equal(other.status, 'beacon-controls-failed')
  assert.deepEqual(other.reasons, ['Mutation undo-a: a left an uncaught error in a peer that its control does not name (dApp: unhandled rejection: Error: x)'])
  assert.equal(other.mutants!.killed, 1)
  const named = [{ id: 'undo-a', kills: [{ id: 'a', problems: ['a notices the edit'], uncaught: ['dApp: unhandled rejection: Error: x'] }] }, expectedMutations[1]!]
  assert.equal(remote({ mutations: [withErrors('dApp: unhandled rejection: Error: x'), killed[1]!], expectedMutations: named }).status, 'beacon-checks-as-expected')
  const absent = remote({ expectedMutations: named })
  assert.equal(absent.status, 'beacon-controls-failed')
  assert.deepEqual(absent.reasons, ['Mutation undo-a: a did not leave the uncaught error its control names (dApp: unhandled rejection: Error: x)'])
})

test('a run with a development option is incomplete, also when it left nothing out', () => {
  const partial = beaconVerdict({ lane: 'candidate', specs, results: [result('a', 'fail', recordedA), result('b', 'pass')], developmentOptions: ['--only', '--no-mutations'] })
  assert.equal(partial.status, 'beacon-incomplete')
  assert.deepEqual(partial.reasons, ['Run with --only, which is for development only', 'Run with --no-mutations, which is for development only'])
  assert.equal(candidate(result('a', 'fail', recordedA)).status, 'beacon-checks-as-expected')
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
  assert.deepEqual(beaconVerdict({ lane: 'remote', specs, results: [result('a', 'pass'), result('b', 'pass')], expectedMutations }).reasons, ['Mutation controls were not run'])
  assert.deepEqual(remote({ mutations: [killed[0]!] }).reasons, ['Mutation control undo-b has 0 results'])
  assert.deepEqual(remote({ mutations: [...killed, { id: 'other', applied: true, kills: [] }] }).reasons, ['Result for unknown mutation other'])
  assert.deepEqual(remote({ mutations: [{ id: 'undo-a', applied: true, kills: [] }, killed[1]!] }).reasons, ['Mutation undo-a has 0 results for a'])
})

test('provenance problems make the verdict incomplete even when every check passes', () => {
  const verdict = remote({ provenanceProblems: ['beacon-core differs between the two pins'] })
  assert.equal(verdict.status, 'beacon-incomplete')
  assert.deepEqual(verdict.reasons, ['beacon-core differs between the two pins'])
})

const knownSpec: BeaconCheckSpec = {
  id: 'known',
  outcomes: { historical: { status: 'not-applicable', detail: 'This version has no transport' }, stable: { status: 'not-applicable', detail: 'This version has no transport' }, candidate: fails('the dApp did not switch'), remote: fails(/the call was still pending and ended after \d+ ms/) },
  knownFailure: { pull: 'https://example.org/pull/1', note: 'waits for the dApp' }
}
const withKnown = [...specs, knownSpec]
const mutationsWithKnown = [...expectedMutations, { id: 'undo-known', kills: [{ id: 'known', problems: ['the dApp did not switch'] }, { id: 'b', problems: ['b sees no update'] }] }]
const knownRun = (status: BeaconCheckStatus, detail: string, mutationResults: BeaconMutationResult[] = [...killed, kill('undo-known', 'b', 'fail', 'b sees no update')]) => beaconVerdict({
  lane: 'remote', specs: withKnown, results: [result('a', 'pass'), result('b', 'pass'), result('known', status, detail)], mutations: mutationResults, expectedMutations: mutationsWithKnown
})

test('a known failure must fail for its recorded reason, is listed, and is never counted as passed', () => {
  const failing = knownRun('fail', 'the call was still pending and ended after 8022 ms')
  assert.equal(failing.status, 'beacon-known-failures')
  assert.deepEqual(failing.reasons, [])
  assert.deepEqual(failing.knownFailures, [{ id: 'known', pull: 'https://example.org/pull/1', note: 'waits for the dApp', detail: 'the call was still pending and ended after 8022 ms' }])
  assert.equal(failing.counts.pass, 2)
  assert.equal(failing.counts.fail, 1)
  // A worse failure behind the same check is not the known one.
  const worse = knownRun('fail', 'changeAccount() failed: Error: gave up after 5 seconds; the wallet stores A and the dApp uses B')
  assert.equal(worse.status, 'beacon-regression')
  assert.deepEqual(worse.knownFailures, [])
  assert.match(worse.reasons[0]!, /^known: fail for another reason than recorded \(changeAccount\(\) failed/)
  assert.equal(knownRun('error', 'The check threw: Peer exited with code 1').status, 'beacon-incomplete')
  assert.equal(knownRun('timeout', 'The check did not finish').status, 'beacon-regression')
  assert.equal(knownRun('not-applicable', 'This version has no transport').status, 'beacon-regression')
})

test('a known failure that passes turns the run red until its record is removed', () => {
  const fixed = knownRun('pass', 'ok')
  assert.equal(fixed.status, 'beacon-expectation-drift')
  assert.deepEqual(fixed.reasons, ['known passes now: remove its known failure record (https://example.org/pull/1)'])
  assert.deepEqual(fixed.knownFailures, [])
})

test('a known failure hides no other failure and has no control', () => {
  const other = beaconVerdict({ lane: 'remote', specs: withKnown, results: [result('a', 'fail', 'new'), result('b', 'pass'), result('known', 'fail', 'the call was still pending and ended after 1 ms')], mutations: [...killed, kill('undo-known', 'b', 'fail', 'b sees no update')], expectedMutations: mutationsWithKnown })
  assert.equal(other.status, 'beacon-regression')
  assert.equal(other.knownFailures.length, 1)
  // The control's entry for the known failure is not a kill, whatever the mutant run says about it.
  const listed = knownRun('fail', 'the call was still pending and ended after 1 ms')
  assert.deepEqual(listed.mutants, { total: 3, killed: 3, withoutControl: ['known: undo-known proves nothing while the known failure record stands'] })
  const onlyKnown = beaconVerdict({
    lane: 'remote', specs: withKnown, results: [result('a', 'pass'), result('b', 'pass'), result('known', 'fail', 'the call was still pending and ended after 1 ms')],
    mutations: [...killed, { id: 'only-known', applied: true, kills: [] }], expectedMutations: [...expectedMutations, { id: 'only-known', kills: [{ id: 'known', problems: ['x'] }] }]
  })
  assert.deepEqual(onlyKnown.mutants, { total: 3, killed: 2, withoutControl: ['known: only-known proves nothing while the known failure record stands'] })
  const none = beaconVerdict({ lane: 'remote', specs: withKnown, results: [result('a', 'pass'), result('b', 'pass'), result('known', 'fail', 'the call was still pending and ended after 1 ms')], mutations: killed, expectedMutations })
  assert.deepEqual(none.mutants!.withoutControl, ['known: no control while the known failure record stands'])
  assert.equal(none.status, 'beacon-known-failures')
  // The record applies to the remote lane only; a released lane is judged by its own recorded outcome.
  assert.equal(beaconVerdict({ lane: 'candidate', specs: withKnown, results: [result('a', 'fail', recordedA), result('b', 'pass'), result('known', 'fail', 'the dApp did not switch')], expectedMutations: mutationsWithKnown }).status, 'beacon-checks-as-expected')
})

test('the remote lane may be expected to fail only with a known failure record', () => {
  const unexplained: BeaconCheckSpec = { id: 'c', outcomes: { historical: fails('x'), stable: fails('x'), candidate: fails('x'), remote: fails('x') } }
  const verdict = beaconVerdict({ lane: 'remote', specs: [unexplained], results: [result('c', 'fail', 'x')], mutations: [kill('m', 'c', 'fail', 'x')], expectedMutations: [{ id: 'm', kills: [{ id: 'c', problems: ['x'] }] }] })
  assert.equal(verdict.status, 'beacon-incomplete')
  assert.deepEqual(verdict.reasons, ['c: the remote lane must be expected to pass without an uncaught error, or carry a known failure record for what it shows instead'])
  const contradictory: BeaconCheckSpec = { id: 'c', outcomes: { historical: fails('x'), stable: fails('x'), candidate: fails('x'), remote: pass }, knownFailure: { pull: 'p', note: 'n' } }
  assert.equal(beaconVerdict({ lane: 'candidate', specs: [contradictory], results: [result('c', 'fail', 'x')] }).status, 'beacon-incomplete')
})

test('an uncaught error in a peer is a finding even when the check came out as recorded', () => {
  const noisy = { ...result('b', 'pass'), peerErrors: ['dApp: unhandled rejection: TypeError: x is not a function'] }
  const onRemote = remote({ results: [result('a', 'pass'), noisy] })
  assert.equal(onRemote.status, 'beacon-regression')
  assert.deepEqual(onRemote.reasons, ['b: uncaught error in a peer (dApp: unhandled rejection: TypeError: x is not a function)'])
  assert.equal(onRemote.checks[1]!.asExpected, false)
  assert.equal(candidate(result('a', 'fail', recordedA), noisy).status, 'beacon-expectation-drift')
})

test('an uncaught error on record for a released lane must occur, and only that one', () => {
  const line = 'Wallet: unhandled rejection: TypeError: fetch failed'
  const recorded: BeaconCheckSpec = { id: 'r', outcomes: { historical: { status: 'pass', uncaught: [line] }, stable: { ...fails('old'), uncaught: [/Wallet: unhandled rejection: Error: gave up after \d+ ms/] }, candidate: pass, remote: pass } }
  const run = (lane: 'historical' | 'stable' | 'candidate', status: BeaconCheckStatus, detail: string, peerErrors?: string[]) =>
    beaconVerdict({ lane, specs: [recorded], results: [{ ...result('r', status, detail), ...(peerErrors ? { peerErrors } : {}) }] })
  assert.equal(run('historical', 'pass', 'ok', [line]).status, 'beacon-checks-as-expected')
  // The same error twice is the same finding.
  assert.equal(run('historical', 'pass', 'ok', [line, line]).status, 'beacon-checks-as-expected')
  const gone = run('historical', 'pass', 'ok')
  assert.equal(gone.status, 'beacon-expectation-drift')
  assert.deepEqual(gone.reasons, ['r: the uncaught error on record did not occur (' + line + ')'])
  const another = run('historical', 'pass', 'ok', [line, 'dApp: uncaught exception: RangeError: x'])
  assert.equal(another.status, 'beacon-expectation-drift')
  assert.deepEqual(another.reasons, ['r: uncaught error in a peer (dApp: uncaught exception: RangeError: x)'])
  assert.equal(run('historical', 'pass', 'ok', ['dApp: unhandled rejection: TypeError: fetch failed']).status, 'beacon-expectation-drift')
  assert.equal(run('stable', 'fail', 'old', ['Wallet: unhandled rejection: Error: gave up after 5012 ms']).status, 'beacon-checks-as-expected')
  assert.equal(run('stable', 'fail', 'old', ['Wallet: unhandled rejection: Error: gave up after a while']).status, 'beacon-expectation-drift')
  assert.equal(run('candidate', 'pass', 'ok', [line]).status, 'beacon-expectation-drift')
})

test('on the remote lane an uncaught error can be on record only as a known failure, and the check keeps its control', () => {
  const line = 'Wallet: unhandled rejection: Error: gave up'
  const outcomes = { historical: pass, stable: pass, candidate: pass, remote: { status: 'pass' as const, uncaught: [line] } }
  const controls = [{ id: 'm', kills: [{ id: 'r', problems: ['x'] }] }]
  const run = (spec: BeaconCheckSpec, status: BeaconCheckStatus, peerErrors?: string[], detail = 'ok') => beaconVerdict({
    lane: 'remote', specs: [spec], results: [{ ...result('r', status, detail), ...(peerErrors ? { peerErrors } : {}) }], mutations: [kill('m', 'r', 'fail', 'x')], expectedMutations: controls
  })
  const unexplained = run({ id: 'r', outcomes }, 'pass', [line])
  assert.equal(unexplained.status, 'beacon-incomplete')
  assert.deepEqual(unexplained.reasons, ['r: the remote lane must be expected to pass without an uncaught error, or carry a known failure record for what it shows instead'])
  const known: BeaconCheckSpec = { id: 'r', outcomes, knownFailure: { pull: 'https://example.org/pull/2', note: 'a rejection nobody handles' } }
  const recorded = run(known, 'pass', [line, line])
  assert.equal(recorded.status, 'beacon-known-failures')
  assert.deepEqual(recorded.knownFailures, [{ id: 'r', pull: 'https://example.org/pull/2', note: 'a rejection nobody handles', detail: 'uncaught in a peer: ' + line }])
  // The check passes on the pinned build, so its mutant still counts.
  assert.deepEqual(recorded.mutants, { total: 1, killed: 1, withoutControl: [] })
  const fixed = run(known, 'pass')
  assert.equal(fixed.status, 'beacon-expectation-drift')
  assert.deepEqual(fixed.reasons, ['r passes now: remove its known failure record (https://example.org/pull/2)'])
  const another = run(known, 'pass', ['Wallet: unhandled rejection: TypeError: other'])
  assert.equal(another.status, 'beacon-regression')
  assert.deepEqual(another.reasons, ['r: uncaught error in a peer (Wallet: unhandled rejection: TypeError: other)', 'r: the uncaught error on record did not occur (' + line + ')'])
  assert.deepEqual(another.knownFailures, [])
  assert.equal(run(known, 'pass', [line, 'dApp: uncaught exception: RangeError: x']).status, 'beacon-regression')
  const failing = run(known, 'fail', [line], 'the wallet stores another account')
  assert.equal(failing.status, 'beacon-regression')
  assert.equal(run(known, 'error', [line], 'The check threw: x').status, 'beacon-incomplete')
  // A known failure that fails may also have an uncaught error on record; then both must show.
  const both: BeaconCheckSpec = { id: 'r', outcomes: { ...outcomes, remote: { status: 'fail', problems: ['still pending'], uncaught: [line] } }, knownFailure: { pull: 'p', note: 'n' } }
  const none = [{ id: 'm', kills: [{ id: 'r', problems: ['x'] }] }]
  const judge = (peerErrors?: string[]) => beaconVerdict({ lane: 'remote', specs: [both], results: [{ ...result('r', 'fail', 'still pending'), ...(peerErrors ? { peerErrors } : {}) }], mutations: [{ id: 'm', applied: true, kills: [] }], expectedMutations: none })
  assert.equal(judge([line]).status, 'beacon-known-failures')
  assert.equal(judge().status, 'beacon-regression')
  assert.deepEqual(judge().reasons, ['r: the uncaught error on record did not occur (' + line + ')'])
})

test('a regression outranks failed controls, and incomplete outranks both', () => {
  const both = remote({ results: [result('a', 'fail', 'new'), result('b', 'pass')], mutations: [kill('undo-a', 'a', 'pass', 'ok'), killed[1]!] })
  assert.equal(both.status, 'beacon-regression')
  assert.equal(both.reasons.length, 2)
  assert.equal(remote({ results: [result('a', 'fail', 'new')] }).status, 'beacon-incomplete')
})

test('only a run that came out as recorded exits 0', () => {
  assert.equal(beaconExitCode('beacon-checks-as-expected'), 0)
  assert.equal(beaconExitCode('beacon-known-failures'), 0)
  for (const status of ['beacon-regression', 'beacon-controls-failed', 'beacon-expectation-drift', 'beacon-incomplete', 'interrupted', 'failed', 'running', '', 'beacon-interop-failed']) {
    assert.equal(beaconExitCode(status), 1, status)
  }
})
