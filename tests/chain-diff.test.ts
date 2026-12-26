import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'
import { intendedChanges, type IntendedChange } from '../e2e/chain/intended-changes.ts'
import { compareRepeats, diffChain, diffReports, explainPair, loadLane, renderDiff, type DiffLane, type LaneInput } from '../scripts/chain-diff.ts'
import type { ChainCaseStatus, ChainEvidence } from '../scripts/chain-verdict.ts'

const ids = ['transfer', 'fee-limit', 'unpack'] as const
type Observations = Record<string, Record<string, unknown>>

// What went wrong inside a case: the names of its failed checks, or the error of its crash.
type Failures = Record<string, { failed?: string[]; crash?: string }>

function lane(name: DiffLane, observations: Observations, statuses: Record<string, ChainCaseStatus> = {}, failures: Failures = {}): LaneInput {
  const statusOf = (id: string): ChainCaseStatus => statuses[id] ?? (failures[id]?.crash ? 'error' : failures[id]?.failed?.length ? 'failed' : 'passed')
  const evidence = {
    schema: 1, lane: name, sandboxRun: 'run', seed: 1, installed: {}, chain: { image: '', chainId: '', protocol: '', finalLevel: 1 },
    registered: [...ids],
    cases: Object.entries(observations).map(([id, observation]) => ({
      id, status: statusOf(id), observation, evidence: {}, durationMs: 1,
      checks: [{ name: 'c', ok: true }, ...(failures[id]?.failed ?? []).map(check => ({ name: check, ok: false, detail: 'a value of this run' }))],
      ...(failures[id]?.crash ? { error: failures[id]!.crash } : {})
    }))
  } as unknown as ChainEvidence
  return { evidence, statuses: new Map(Object.keys(observations).map(id => [id, statusOf(id)])) }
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

test('a declared change must match the older value as well as the newer one', () => {
  // The newer lane shows what the entry says, but the older lane never had the value the entry starts from.
  const wrongFrom: IntendedChange[] = [rules[0]!, { ...rules[1]!, from: 'accepted' }]
  const diff = run(remoteChanged, wrongFrom)
  const line = diff.lines.find(item => item.id === 'unpack')!
  assert.deepEqual([line.class, line.blocks], ['regression', true])
  assert.match(line.detail, /declared change at depth1002 has other values: "ok" -> \{"class":"MichelineParseError"\}/)
  assert.equal(run(remoteChanged).lines.find(item => item.id === 'unpack')!.class, 'intended change')
})

test('a case whose precondition was not met on a lane is reported as not run, not as a difference', () => {
  const unmet = { transfer: { crash: 'PreconditionNotMet: the second transfer was sent while the first was in no block in none of 3 attempts (attempt 1: late)' } }
  const diff = diffChain({ stable: lane('stable', same), candidate: lane('candidate', same), remote: lane('remote', same, {}, unmet) }, { caseIds: ids, rules: [] })
  const line = diff.lines.find(item => item.id === 'transfer')!
  assert.deepEqual([line.class, line.blocks, line.statuses.remote], ['not run', true, 'error'])
  assert.match(line.detail, /^precondition not met on remote: the second transfer was sent while the first was in no block in none of 3 attempts/)
  assert.deepEqual([diff.status, diff.counts.notRun, diff.counts.regression], ['blocked', 1, 0])
  // Also when the observations differ: nothing of that case is compared.
  const other = diffChain({ stable: lane('stable', same), candidate: lane('candidate', same), remote: lane('remote', { ...same, transfer: { costs: [] } }, {}, unmet) }, { caseIds: ids, rules: [] })
  assert.equal(other.lines.find(item => item.id === 'transfer')!.class, 'not run')
  // Repeats of a lane are not repeatable with it, even when every run ended that way.
  const repeats = compareRepeats([lane('remote', same, {}, unmet), lane('remote', same, {}, unmet)], ids)
  assert.deepEqual([repeats.status, repeats.unstable], ['not-repeatable', ['transfer']])
  assert.match(repeats.lines[0]!.detail, /precondition not met in run 1: the second transfer/)
})

test('report directories are compared only when they are full runs with one seed and one harness source', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chain-diff-test-'))
  const passed = (id: string) => ({ id, status: 'passed', checks: [{ name: 'c', ok: true }], observation: { value: 1 }, evidence: {}, durationMs: 1 })
  let counter = 0
  const report = async (name: DiffLane, result: object = {}, seed = 7) => {
    const directory = path.join(root, name + '-' + counter++)
    await mkdir(directory)
    await writeFile(path.join(directory, 'result.json'), JSON.stringify({ suite: 'sdk-chain', lane: name, sandboxRun: 'run', sourceSha256: 'aaa', ...result }))
    await writeFile(path.join(directory, 'chain.json'), JSON.stringify({
      schema: 1, lane: name, sandboxRun: 'run', seed, installed: {}, chain: { image: '', chainId: '', protocol: '', finalLevel: 1 },
      registered: [...chainCaseIds], cases: chainCaseIds.map(passed)
    }))
    return directory
  }
  try {
    const [stable, candidate, remote] = [await report('stable'), await report('candidate'), await report('remote')]
    const clean = diffReports({ stable, candidate, remote }, { rules: [] })
    assert.deepEqual([clean.diff.status, clean.diff.reasons, clean.diff.counts.identical], ['no-regression', [], chainCaseIds.length])
    assert.equal(clean.infos.candidate?.directory, candidate)

    const otherSeed = diffReports({ stable, candidate, remote: await report('remote', {}, 8) }, { rules: [] })
    assert.deepEqual([otherSeed.diff.status, otherSeed.diff.reasons], ['blocked', ['The lanes ran with different seeds']])
    const otherSource = diffReports({ stable, candidate: await report('candidate', { sourceSha256: 'bbb' }), remote }, { rules: [] })
    assert.deepEqual([otherSource.diff.status, otherSource.diff.reasons], ['blocked', ['The lanes ran different harness sources']])

    assert.throws(() => loadLane(candidate, 'remote'), /is not an sdk-chain report for lane remote/)
    const partial = await report('remote', { only: 'offline' })
    assert.throws(() => diffReports({ stable, candidate, remote: partial }, { rules: [] }), /is a partial or control run and cannot be compared/)
    const control = await report('candidate', { control: { name: 'pack-int-tag' } })
    assert.throws(() => loadLane(control, 'candidate'), /is a partial or control run and cannot be compared/)
    assert.equal(diffReports({ stable, candidate }, { rules: [] }).diff.status, 'blocked', 'a lane without a report blocks')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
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

const red = (failures: Partial<Record<DiffLane, Failures>>, declared: IntendedChange[] = [], remote = same) => diffChain({
  stable: lane('stable', same, {}, failures.stable), candidate: lane('candidate', same, {}, failures.candidate), remote: lane('remote', remote, {}, failures.remote)
}, { caseIds: ids, rules: declared })
const storageLimit = { transfer: { failed: ['storage limit 0: Taquito refuses to send it'] } }

test('a case that is red on every lane is identical only when the same checks fail in it', () => {
  const sameFailure = red({ stable: storageLimit, candidate: storageLimit, remote: storageLimit })
  const line = sameFailure.lines.find(item => item.id === 'transfer')!
  assert.deepEqual([line.class, line.blocks], ['identical', false])
  assert.match(line.detail, /Fails on stable, candidate, remote/)
  assert.equal(sameFailure.status, 'no-regression')
})

test('a new failed check inside a case that is red on every lane is a regression', () => {
  const more = { transfer: { failed: [...storageLimit.transfer.failed, 'Taquito reports the status the node stores'] } }
  const diff = red({ stable: storageLimit, candidate: storageLimit, remote: more })
  const line = diff.lines.find(item => item.id === 'transfer')!
  assert.deepEqual([line.class, line.blocks, line.statuses], ['regression', true, { stable: 'failed', candidate: 'failed', remote: 'failed' }])
  assert.match(line.detail, /fails on remote and not on candidate: "Taquito reports the status the node stores"/)
  assert.equal(diff.status, 'blocked')
  // Another check in place of the old one is both a new failure and an unexplained fix.
  const other = red({ stable: storageLimit, candidate: storageLimit, remote: { transfer: { failed: ['the balance did not move'] } } })
  assert.match(other.lines[0]!.detail, /fails on remote and not on candidate: "the balance did not move"/)
  assert.match(other.lines[0]!.detail, /fails on candidate and not on remote, and no declared change explains it: "storage limit 0: Taquito refuses to send it"/)
  // The same holds between the two older lanes, and a declared change does not excuse a new failure.
  const early = red({ stable: storageLimit, candidate: more, remote: more }, [{ case: 'transfer', between: 'stable-candidate', path: 'costs', from: same.transfer!.costs, to: same.transfer!.costs, commits: ['abc'], note: 'n' }])
  assert.match(early.lines[0]!.detail, /fails on candidate and not on stable: "Taquito reports the status the node stores"/)
})

test('a crash on one lane is a regression where the other lanes only fail, or crash in another way', () => {
  const crashed = { transfer: { crash: 'TypeError: operation.status is not a function at hash oo1234' } }
  const diff = red({ stable: storageLimit, candidate: storageLimit, remote: crashed })
  const line = diff.lines.find(item => item.id === 'transfer')!
  assert.deepEqual([line.class, line.statuses.candidate, line.statuses.remote], ['regression', 'failed', 'error'])
  assert.match(line.detail, /crashes on remote and not on candidate: TypeError: operation.status is not a function/)
  // The same crash on every lane is the same outcome. The message holds values of one run and is not compared.
  const everywhere = red({ stable: crashed, candidate: crashed, remote: { transfer: { crash: 'TypeError: operation.status is not a function at hash oo9999' } } })
  assert.equal(everywhere.lines[0]!.class, 'identical')
  const otherClass = red({ stable: crashed, candidate: crashed, remote: { transfer: { crash: 'Error: Case timed out' } } })
  assert.equal(otherClass.lines[0]!.class, 'regression')
  assert.match(otherClass.lines[0]!.detail, /crashes on remote in another way than on candidate: Error: Case timed out/)
})

test('a check or a crash that goes away needs a declared change, like a case that starts to pass', () => {
  const two = { unpack: { failed: ['depth 1002 is refused', 'depth 1001 is packed'] } }
  const one = { unpack: { failed: ['depth 1001 is packed'] } }
  const silent = red({ stable: two, candidate: two, remote: one })
  assert.equal(silent.lines.find(item => item.id === 'unpack')!.class, 'regression')
  assert.match(silent.lines.find(item => item.id === 'unpack')!.detail, /fails on candidate and not on remote, and no declared change explains it: "depth 1002 is refused"/)
  const declared = red({ stable: two, candidate: two, remote: one }, [rules[1]!], { ...same, unpack: { depth1002: { class: 'MichelineParseError' } } })
  const line = declared.lines.find(item => item.id === 'unpack')!
  assert.deepEqual([line.class, line.commits], ['intended change', ['3f64468e']])
  assert.match(line.detail, /Fails on stable, candidate, remote/)
  const crashGone = red({ stable: { unpack: { crash: 'RangeError: too deep' } }, candidate: { unpack: { crash: 'RangeError: too deep' } }, remote: one })
  assert.match(crashGone.lines.find(item => item.id === 'unpack')!.detail, /crashes on candidate and not on remote, and no declared change explains it: RangeError: too deep/)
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
  // A case that is red in every run must fail the same checks in every run.
  const redOnce = lane('candidate', same, {}, { transfer: { failed: ['storage limit 0'] } })
  assert.equal(compareRepeats([redOnce, lane('candidate', same, {}, { transfer: { failed: ['storage limit 0'] } })], ids).status, 'repeatable')
  const otherCheck = compareRepeats([redOnce, lane('candidate', same, {}, { transfer: { failed: ['storage limit 0', 'the counter did not move'] } })], ids)
  assert.deepEqual(otherCheck.unstable, ['transfer'])
  assert.match(otherCheck.lines[0]!.detail, /run 2 fails other checks than run 1: "the counter did not move"/)
  const crash = compareRepeats([redOnce, lane('candidate', same, {}, { transfer: { crash: 'Error: Case timed out' } })], ids)
  assert.match(crash.lines[0]!.detail, /run 2 crashes: Error: Case timed out/)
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
