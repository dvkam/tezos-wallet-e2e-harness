import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'
import { chainCases } from '../e2e/chain/cases/index.ts'
import { controls, judgeControl } from '../e2e/chain/controls.ts'
import { chainVerdict, requiredSdkPackages } from '../scripts/chain-verdict.ts'
import { parseChainArgs } from '../scripts/run-chain.ts'

const ids = ['a.one', 'a.two', 'b.three'] as const
const expected = { lane: 'candidate', sandboxRun: 'run-1', taquito: '25.2.0', caseIds: ids }
const passed = (id: string) => ({
  id, status: 'passed', checks: [{ name: 'the node agrees', ok: true }], observation: { value: 1 }, evidence: {}, durationMs: 10
})
function evidence(overrides: Record<string, unknown> = {}) {
  return {
    schema: 1, lane: 'candidate', sandboxRun: 'run-1', seed: 1,
    installed: Object.fromEntries(requiredSdkPackages.map(name => [name, { version: '25.2.0', directory: '/w/node_modules/' + name }])),
    chain: { image: 'tezbox', chainId: 'NetX', protocol: 'Ps', finalLevel: 9 },
    registered: [...ids],
    cases: ids.map(passed),
    ...overrides
  }
}

test('a lane passes only when every pinned case ran once and every check held', () => {
  const verdict = chainVerdict(evidence(), expected)
  assert.equal(verdict.status, 'chain-passed')
  assert.deepEqual(verdict.counts, { expected: 3, passed: 3, failed: 0, error: 0, notRun: 0 })
  assert.deepEqual(verdict.reasons, [])
})

test('a case that did not run is not a pass', () => {
  const verdict = chainVerdict(evidence({ cases: [passed('a.one'), passed('b.three')] }), expected)
  assert.equal(verdict.status, 'chain-failed')
  assert.equal(verdict.counts.notRun, 1)
  assert.deepEqual(verdict.reasons, ['Not run: a.two'])
  assert.equal(verdict.cases.find(item => item.id === 'a.two')?.status, 'not-run')
})

test('a failed check, a crash, a case without checks and a duplicate each fail the lane', () => {
  const failing = { ...passed('a.one'), checks: [{ name: 'the balance moved', ok: false, detail: 'got 1' }] }
  assert.match(chainVerdict(evidence({ cases: [failing, passed('a.two'), passed('b.three')] }), expected).reasons.join(), /Failed: a\.one \(the balance moved\)/)
  const crashed = { ...passed('a.two'), status: 'error', checks: [], error: 'TypeError: boom' }
  assert.match(chainVerdict(evidence({ cases: [passed('a.one'), crashed, passed('b.three')] }), expected).reasons.join(), /Crashed: a\.two \(TypeError: boom\)/)
  const empty = { ...passed('b.three'), checks: [] }
  assert.equal(chainVerdict(evidence({ cases: [passed('a.one'), passed('a.two'), empty] }), expected).status, 'chain-failed')
  const twice = chainVerdict(evidence({ cases: [...ids.map(passed), passed('a.one')] }), expected)
  assert.match(twice.reasons.join(), /Ran 2 times: a\.one/)
  assert.equal(twice.cases.find(item => item.id === 'a.one')?.status, 'failed')
})

test('the recorded status is not trusted over the checks', () => {
  const lying = { ...passed('a.one'), checks: [{ name: 'receipt applied', ok: false }] }
  const verdict = chainVerdict(evidence({ cases: [lying, passed('a.two'), passed('b.three')] }), expected)
  assert.equal(verdict.cases[0]?.status, 'failed')
  assert.equal(verdict.status, 'chain-failed')
})

test('evidence from another lane, run, registry or SDK version fails', () => {
  assert.match(chainVerdict(evidence({ lane: 'stable' }), expected).reasons.join(), /lane stable, not candidate/)
  assert.match(chainVerdict(evidence({ sandboxRun: 'run-2' }), expected).reasons.join(), /another sandbox run/)
  assert.match(chainVerdict(evidence({ registered: ['a.one', 'b.three'] }), expected).reasons.join(), /registry in the run differs/)
  assert.match(chainVerdict(evidence({ cases: [...ids.map(passed), passed('z.extra')] }), expected).reasons.join(), /Unknown case in the evidence: z\.extra/)
  const mixed = evidence()
  ;(mixed.installed as Record<string, { version: string }>)['@taquito/rpc']!.version = '25.1.1'
  assert.match(chainVerdict(mixed, expected).reasons.join(), /@taquito\/rpc is 25\.1\.1, but the lane pins 25\.2\.0/)
  const missing = evidence()
  delete (missing.installed as Record<string, unknown>)['@taquito/signer']
  assert.match(chainVerdict(missing, expected).reasons.join(), /No installed version recorded for @taquito\/signer/)
})

test('on the remote lane a build stamp must be the pinned commit', () => {
  const pinned = 'd2cba65d6618bda6990e5e35ab986470840b53e5'
  const stamped = (commit: string) => {
    const value = evidence({ lane: 'remote' })
    for (const name of ['@taquito/rpc', '@taquito/signer', '@taquito/utils']) (value.installed as Record<string, { commitHash?: string }>)[name]!.commitHash = commit
    return value
  }
  const remote = { ...expected, lane: 'remote', commit: pinned }
  assert.equal(chainVerdict(stamped(pinned), remote).status, 'chain-passed')
  assert.match(chainVerdict(stamped('e965b3c280d7cba0ab4556b64026719882514956'), remote).reasons.join(), /@taquito\/rpc was built from e965b3c2/)
  assert.match(chainVerdict(evidence({ lane: 'remote' }), remote).reasons.join(), /No installed package carries the pinned commit/)
})

test('malformed evidence fails with every case not run', () => {
  const verdict = chainVerdict({ schema: 1, cases: 'none' }, expected)
  assert.equal(verdict.status, 'chain-failed')
  assert.equal(verdict.counts.notRun, 3)
  assert.match(verdict.reasons[0] ?? '', /malformed/)
})

test('the case registry and the pinned case list are the same list', () => {
  assert.deepEqual(chainCases.map(entry => entry.id), [...chainCaseIds])
  assert.equal(new Set(chainCaseIds).size, chainCaseIds.length)
  for (const entry of chainCases) assert.ok(entry.title.length > 10, entry.id + ' needs a title')
})

test('a control counts as caught only when the lane failed and every named case failed', () => {
  for (const [name, control] of Object.entries(controls)) {
    for (const id of control.mustFail) assert.ok((chainCaseIds as readonly string[]).includes(id), name + ' names unknown case ' + id)
    const mustDiffer = control.mustDiffer ?? []
    for (const id of mustDiffer) assert.ok((chainCaseIds as readonly string[]).includes(id), name + ' names unknown case ' + id)
    assert.ok(control.alternatives.length > 0)
    assert.ok(control.mustFail.length + mustDiffer.length > 0, name + ' names no case')
    const baseline = Object.fromEntries(chainCaseIds.map(id => [id, { value: 1 }]))
    const changed = { ...baseline, ...Object.fromEntries(mustDiffer.map(id => [id, { value: 2 }])) }
    const failedAll = chainVerdict(evidence({
      registered: [...chainCaseIds],
      cases: chainCaseIds.map(id => control.mustFail.includes(id) ? { ...passed(id), checks: [{ name: 'x', ok: false }] } : passed(id))
    }), { ...expected, caseIds: chainCaseIds })
    const caught = judgeControl(name, failedAll, { run: changed, baseline })
    assert.equal(caught.caught, true)
    assert.deepEqual(caught.differedWhilePassing, [...mustDiffer])
    const allPassed = chainVerdict(evidence({ registered: [...chainCaseIds], cases: chainCaseIds.map(passed) }), { ...expected, caseIds: chainCaseIds })
    const unchanged = judgeControl(name, allPassed, { run: baseline, baseline })
    assert.deepEqual([unchanged.caught, unchanged.missed, unchanged.undetected], [false, [...control.mustFail], [...mustDiffer]])
    if (mustDiffer.length) assert.throws(() => judgeControl(name, allPassed, { run: baseline }), /needs --baseline/)
  }
})

test('the runner arguments are validated', () => {
  assert.deepEqual(parseChainArgs([]), { lane: 'stable', only: undefined, control: undefined, seed: undefined, baseline: undefined })
  assert.deepEqual(parseChainArgs(['--lane', 'remote', '--only', 'offline,rpc.fault.429', '--seed', '7']),
    { lane: 'remote', only: 'offline,rpc.fault.429', control: undefined, seed: '7', baseline: undefined })
  assert.equal(parseChainArgs(['--control', 'gas-buffer-zero', '--baseline', 'reports/x']).baseline, 'reports/x')
  assert.throws(() => parseChainArgs(['--baseline', 'reports/x']), /belongs to --control/)
  assert.throws(() => parseChainArgs(['--lane', 'nightly']), /Unknown consumer lane/)
  assert.throws(() => parseChainArgs(['--lane']), /Missing value/)
  assert.throws(() => parseChainArgs(['--only', '../x']), /case ids/)
  assert.throws(() => parseChainArgs(['--retries', '2']), /Use --lane/)
  assert.throws(() => parseChainArgs(['--seed', '-1']), /nonnegative integer/)
})
