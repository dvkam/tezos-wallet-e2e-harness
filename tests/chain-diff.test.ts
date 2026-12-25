import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'
import { intendedChanges, type IntendedChange } from '../e2e/chain/intended-changes.ts'
import { compareRepeats, diffChain, explainPair, renderDiff, type DiffLane, type LaneInput } from '../scripts/chain-diff.ts'
import type { ChainCaseStatus, ChainEvidence } from '../scripts/chain-verdict.ts'

const ids = ['transfer', 'fee-limit', 'unpack'] as const
type Observations = Record<string, Record<string, unknown>>

function lane(name: DiffLane, observations: Observations, statuses: Record<string, ChainCaseStatus> = {}): LaneInput {
  const evidence = {
    schema: 1, lane: name, sandboxRun: 'run', seed: 1, installed: {}, chain: { image: '', chainId: '', protocol: '', finalLevel: 1 },
    registered: [...ids],
    cases: Object.entries(observations).map(([id, observation]) => ({ id, status: 'passed', checks: [{ name: 'c', ok: true }], observation, evidence: {}, durationMs: 1 }))
  } as unknown as ChainEvidence
  return { evidence, statuses: new Map(Object.keys(observations).map(id => [id, statuses[id] ?? 'passed'])) }
}
const same: Observations = {
  transfer: { costs: [{ kind: 'transaction', fee: '400' }] },
  'fee-limit': { below: { thrown: false, applied: true } },
  unpack: { depth1002: 'ok' }
}
const rules: IntendedChange[] = [
  {
    case: 'fee-limit', between: 'candidate-remote', path: 'below', from: { thrown: false, applied: true },
    to: { thrown: true, class: 'FeeLimitExceededError' }, commits: ['6ff0c9fe'], note: 'maxFeeMutez'
  },
  { case: 'unpack', between: 'candidate-remote', path: 'depth1002', from: 'ok', to: { class: 'MichelineParseError' }, commits: ['3f64468e'], note: 'depth limit' }
]
const remoteChanged: Observations = {
  ...same,
  'fee-limit': { below: { thrown: true, class: 'FeeLimitExceededError' } },
  unpack: { depth1002: { class: 'MichelineParseError' } }
}
const run = (remote: Observations, declared = rules, extra: Partial<Record<DiffLane, LaneInput>> = {}) => diffChain(
  { stable: lane('stable', same), candidate: lane('candidate', same), remote: lane('remote', remote), ...extra }, { caseIds: ids, rules: declared })

test('equal observations on every lane are identical and do not block', () => {
  const diff = run(same, [])
  assert.equal(diff.status, 'no-regression')
  assert.deepEqual(diff.counts, { cases: 3, identical: 3, intended: 0, regression: 0, notRun: 0 })
})

test('a declared change that matches both values exactly is an intended change with its commits', () => {
  const diff = run(remoteChanged)
  assert.equal(diff.status, 'no-regression')
  assert.deepEqual(diff.lines.map(line => [line.id, line.class, line.commits]),
    [['transfer', 'identical', []], ['fee-limit', 'intended change', ['6ff0c9fe']], ['unpack', 'intended change', ['3f64468e']]])
})

test('an undeclared difference is a regression and blocks', () => {
  const diff = run({ ...remoteChanged, transfer: { costs: [{ kind: 'transaction', fee: '401' }] } })
  assert.equal(diff.status, 'blocked')
  const line = diff.lines.find(item => item.id === 'transfer')!
  assert.equal(line.class, 'regression')
  assert.match(line.detail, /candidate-remote costs\.0\.fee: "400" -> "401"/)
  assert.match(diff.reasons.join('\n'), /transfer: regression/)
})

test('a declared change does not cover another value or another path', () => {
  const otherValue = run({ ...remoteChanged, unpack: { depth1002: { class: 'RangeError' } } })
  assert.equal(otherValue.lines.find(item => item.id === 'unpack')?.class, 'regression')
  assert.match(otherValue.lines.find(item => item.id === 'unpack')!.detail, /declared change at depth1002 has other values/)
  const extraPath = run({ ...remoteChanged, unpack: { depth1002: { class: 'MichelineParseError' }, depth1001: 'broken' } })
  assert.equal(extraPath.lines.find(item => item.id === 'unpack')?.class, 'regression')
  assert.match(extraPath.lines.find(item => item.id === 'unpack')!.detail, /depth1001: absent -> "broken"/)
})

test('a declared change that did not happen blocks', () => {
  const diff = run(same)
  assert.equal(diff.status, 'blocked')
  assert.match(diff.lines.find(item => item.id === 'fee-limit')!.detail, /declared change did not happen at below \(6ff0c9fe\)/)
})

test('a case that did not run on one lane blocks and is not compared', () => {
  const partial = Object.fromEntries(Object.entries(remoteChanged).filter(([id]) => id !== 'transfer'))
  const diff = run(partial)
  const line = diff.lines.find(item => item.id === 'transfer')!
  assert.deepEqual([line.class, line.blocks, line.detail], ['not run', true, 'not run on remote'])
  assert.equal(diff.status, 'blocked')
  const missingLane = diffChain({ stable: lane('stable', same), candidate: lane('candidate', same) }, { caseIds: ids, rules: [] })
  assert.equal(missingLane.status, 'blocked')
  assert.match(missingLane.reasons.join('\n'), /No evidence for lane remote/)
  assert.equal(missingLane.counts.notRun, 3)
})

test('a case that passes on the older lane and fails on the newer one is a regression even with equal observations', () => {
  const diff = run(same, [], { remote: lane('remote', same, { transfer: 'failed' }) })
  const line = diff.lines.find(item => item.id === 'transfer')!
  assert.equal(line.class, 'regression')
  assert.match(line.detail, /passes on candidate, failed on remote/)
})

test('a case that fails the same way on every lane is identical, and the line says it fails', () => {
  const failed = { transfer: 'failed' as const }
  const diff = diffChain({ stable: lane('stable', same, failed), candidate: lane('candidate', same, failed), remote: lane('remote', same, failed) },
    { caseIds: ids, rules: [] })
  const line = diff.lines.find(item => item.id === 'transfer')!
  assert.deepEqual([line.class, line.blocks], ['identical', false])
  assert.match(line.detail, /Fails on stable, candidate, remote/)
})

test('a fix needs a declared change: failing on the older lane and passing on the newer one is not accepted silently', () => {
  const diff = diffChain({ stable: lane('stable', same), candidate: lane('candidate', same, { unpack: 'failed' }), remote: lane('remote', same) },
    { caseIds: ids, rules: [] })
  assert.match(diff.lines.find(item => item.id === 'unpack')!.detail, /failed on candidate, passes on remote, and no declared change explains it/)
})

test('explainPair reports each differing leaf and treats a missing key as a difference', () => {
  const result = explainPair('x', 'stable-candidate', { a: 1, b: [1, 2] }, { a: 1, b: [1, 3], c: null }, [])
  assert.equal(result.differing, 2)
  assert.deepEqual(result.problems, ['stable-candidate b.1: 2 -> 3', 'stable-candidate c: absent -> null'])
})

test('the report has one line per case and marks blocking outcomes', () => {
  const text = renderDiff(run({ ...remoteChanged, transfer: { costs: [] } }), { stable: { directory: 'reports/a', taquito: '25.1.1' } })
  assert.equal(text.split('\n').filter(line => line.startsWith('| `')).length, 3)
  assert.match(text, /\| `transfer` \| passed \| passed \| passed \| \*\*regression\*\* \|/)
  assert.match(text, /Result: \*\*blocked\*\*/)
  assert.match(text, /- `remote`: missing/)
})

test('repeats of one lane are repeatable only when every status and observation is the same', () => {
  const first = lane('candidate', same)
  assert.deepEqual(compareRepeats([first, lane('candidate', same), lane('candidate', same)], ids).status, 'repeatable')
  assert.equal(compareRepeats([first], ids).status, 'not-repeatable', 'one run proves nothing')
  const drift = compareRepeats([first, lane('candidate', { ...same, transfer: { costs: [{ kind: 'transaction', fee: '402' }] } })], ids)
  assert.deepEqual([drift.status, drift.unstable], ['not-repeatable', ['transfer']])
  assert.match(drift.lines[0]!.detail, /run 2 differs from run 1: costs\.0\.fee: "400" -> "402"/)
  const flaky = compareRepeats([first, lane('candidate', same, { unpack: 'failed' })], ids)
  assert.deepEqual(flaky.unstable, ['unpack'])
  assert.match(flaky.lines[2]!.detail, /status passed, failed/)
})

test('every declared change names a pinned case, a lane pair, a commit and both values', () => {
  for (const rule of intendedChanges) {
    assert.ok((chainCaseIds as readonly string[]).includes(rule.case), 'unknown case ' + rule.case)
    assert.ok(['stable-candidate', 'candidate-remote'].includes(rule.between))
    assert.ok(rule.commits.length > 0 && rule.commits.every(commit => /^[0-9a-f]{8,40}$/.test(commit)), rule.case + ' needs commits')
    assert.notDeepEqual(rule.from, rule.to, rule.case + ' ' + rule.path + ' declares no change')
    assert.ok(rule.note.length > 0)
  }
  const keys = intendedChanges.map(rule => rule.case + ' ' + rule.between + ' ' + rule.path)
  assert.equal(new Set(keys).size, keys.length, 'two declared changes share a case, pair and path')
})
