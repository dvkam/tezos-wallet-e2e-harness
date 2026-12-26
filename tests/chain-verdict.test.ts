import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'
import { chainCases } from '../e2e/chain/cases/index.ts'
import { applyControl, controls, judgeControl, type Control } from '../e2e/chain/controls.ts'
import { knownFailures, type KnownFailure } from '../e2e/chain/known-failures.ts'
import { chainExitCode, chainVerdict, requiredSdkPackages } from '../scripts/chain-verdict.ts'
import { parseChainArgs } from '../scripts/run-chain.ts'

const ids = ['a.one', 'a.two', 'b.three'] as const
// These tests use their own three cases, so the pinned list of known failures does not apply.
const expected = { lane: 'candidate', sandboxRun: 'run-1', taquito: '25.2.0', caseIds: ids, knownFailures: [] as KnownFailure[] }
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

test('a case whose precondition was not met fails the lane with a reason of its own', () => {
  const unmet = { ...passed('a.two'), status: 'error', checks: [], error: 'PreconditionNotMet: the replacement was sent while the first operation was in no block in none of 3 attempts (attempt 1: late)' }
  const verdict = chainVerdict(evidence({ cases: [passed('a.one'), unmet, passed('b.three')] }), expected)
  assert.equal(verdict.status, 'chain-failed')
  assert.deepEqual(verdict.reasons, ['Precondition not met, so the case shows nothing: a.two (the replacement was sent while the first operation was in no block in none of 3 attempts (attempt 1: late))'])
  assert.deepEqual(verdict.counts, { expected: 3, passed: 2, failed: 0, error: 1, notRun: 0 })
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

const failing = (id: string, ...names: string[]) => ({ ...passed(id), status: 'failed', checks: [{ name: 'the node agrees', ok: true }, ...names.map(name => ({ name, ok: false, detail: 'got 1' }))] })
const listed: KnownFailure[] = [
  { case: 'a.two', check: 'the counter did not move', lanes: ['candidate', 'remote'], reason: 'Taquito sends the operation although preapply refused it.' },
  { case: 'a.two', check: 'the balance did not move', lanes: ['candidate', 'remote'], reason: 'Taquito sends the operation although preapply refused it.' }
]
const judged = (cases: unknown[], lane = 'candidate') => chainVerdict(evidence({ lane, cases }), { ...expected, lane, knownFailures: listed })

test('a run whose failures are exactly the listed known failures has its own status and exits 0', () => {
  const verdict = judged([passed('a.one'), failing('a.two', 'the counter did not move', 'the balance did not move'), passed('b.three')])
  assert.equal(verdict.status, 'chain-known-failures')
  assert.deepEqual(verdict.reasons, [])
  assert.deepEqual(verdict.knownFailures.map(item => [item.case, item.check, item.reason]), listed.map(item => [item.case, item.check, item.reason]))
  // The case is still counted as failed: the list changes the status of the run, not what happened.
  assert.deepEqual(verdict.counts, { expected: 3, passed: 2, failed: 1, error: 0, notRun: 0 })
  assert.equal(verdict.cases[1]?.status, 'failed')
  assert.deepEqual([chainExitCode('chain-known-failures'), chainExitCode('chain-passed'), chainExitCode('control-caught')], [0, 0, 0])
  for (const status of ['chain-failed', 'control-missed', 'failed', 'interrupted', 'running', '']) assert.equal(chainExitCode(status), 1, status)
  // Without entries for the lane, a run with no failure is a clean pass.
  assert.equal(chainVerdict(evidence(), { ...expected, knownFailures: [] }).status, 'chain-passed')
})

test('the list excuses only the checks it names, on the lanes it names', () => {
  const extra = judged([passed('a.one'), failing('a.two', 'the counter did not move', 'the balance did not move', 'Taquito reports the status the node stores'), passed('b.three')])
  assert.equal(extra.status, 'chain-failed')
  assert.deepEqual(extra.reasons, ['Failed: a.two (Taquito reports the status the node stores)'])
  assert.equal(extra.knownFailures.length, 2, 'the excused checks are still reported')
  const otherCase = judged([failing('a.one', 'the counter did not move'), failing('a.two', 'the counter did not move', 'the balance did not move'), passed('b.three')])
  assert.deepEqual(otherCase.reasons, ['Failed: a.one (the counter did not move)'])
  const crashed = judged([passed('a.one'), { ...failing('a.two', 'the counter did not move', 'the balance did not move'), status: 'error', error: 'Error: Case timed out' }, passed('b.three')])
  assert.equal(crashed.status, 'chain-failed')
  assert.deepEqual(crashed.reasons, ['Crashed: a.two (Error: Case timed out)'])
  assert.equal(crashed.cases[1]?.error, 'Error: Case timed out')
  // The entries are for candidate and remote. On stable the same failures fail the run.
  const onStable = judged([passed('a.one'), failing('a.two', 'the counter did not move', 'the balance did not move'), passed('b.three')], 'stable')
  assert.equal(onStable.status, 'chain-failed')
  assert.deepEqual(onStable.reasons, ['Failed: a.two (the counter did not move; the balance did not move)'])
  assert.deepEqual(onStable.knownFailures, [])
  const notRun = judged([passed('a.one'), passed('b.three')])
  assert.deepEqual([notRun.status, notRun.reasons], ['chain-failed', ['Not run: a.two']])
})

test('a listed check that holds again, or is no longer made, fails the run until its entry is removed', () => {
  const oneFixed = judged([passed('a.one'), failing('a.two', 'the counter did not move'), passed('b.three')])
  assert.equal(oneFixed.status, 'chain-failed')
  assert.deepEqual(oneFixed.reasons, ['Known failure was not checked on candidate: a.two (the balance did not move). Remove this entry.'])
  const holds = { ...failing('a.two', 'the counter did not move'), checks: [{ name: 'the counter did not move', ok: false }, { name: 'the balance did not move', ok: true }] }
  assert.deepEqual(judged([passed('a.one'), holds, passed('b.three')]).reasons, ['Known failure holds again on candidate: a.two (the balance did not move). Remove this entry.'])
  const allFixed = judged([passed('a.one'), passed('a.two'), passed('b.three')])
  assert.equal(allFixed.status, 'chain-failed')
  assert.equal(allFixed.reasons.length, 2)
  const unknownCase = chainVerdict(evidence(), { ...expected, knownFailures: [{ case: 'z.none', check: 'x', lanes: ['candidate'], reason: 'r' }] })
  assert.deepEqual(unknownCase.reasons, ['A known failure names an unknown case: z.none'])
})

test('the pinned known failures name pinned cases and lanes, each check once, with a reason', () => {
  const seen = new Set<string>()
  for (const entry of knownFailures) {
    assert.ok((chainCaseIds as readonly string[]).includes(entry.case), entry.case)
    assert.ok(entry.check.length > 10 && entry.reason.length > 40, entry.case + ': ' + entry.check)
    assert.ok(entry.lanes.length > 0 && entry.lanes.every(lane => ['stable', 'candidate', 'remote', 'historical'].includes(lane)))
    assert.ok(!seen.has(entry.case + '|' + entry.check), 'listed twice: ' + entry.check)
    seen.add(entry.case + '|' + entry.check)
  }
  assert.deepEqual([...new Set(knownFailures.map(entry => entry.case))], ['signer.tz4', 'limits.too-low'])
  assert.deepEqual(knownFailures.filter(entry => entry.case === 'signer.tz4').map(entry => entry.lanes), [['stable', 'candidate']])
})

const table = (control: Partial<Control>): Record<string, Control> => ({
  probe: { about: 'a', file: 'node_modules/@taquito/x/dist/x.umd.js', alternatives: [{ find: 'margin = 100;', replace: 'margin = 0;' }], mustFail: [], ...control }
})
const verdictOf = (cases: unknown[]) => chainVerdict(evidence({ cases }), { ...expected, knownFailures: [] })

test('a control is caught only by the check or the crash it names', () => {
  const byCheck = table({ mustFail: [{ case: 'a.one', check: 'the gas limit is enough' }, { case: 'a.two', check: /^pack equals the node for seed \d+$/ }] })
  const both = verdictOf([failing('a.one', 'the gas limit is enough'), failing('a.two', 'pack equals the node for seed 7'), passed('b.three')])
  assert.deepEqual(judgeControl('probe', both, undefined, byCheck), { caught: true, missed: [], undetected: [], failed: ['a.one', 'a.two'], differedWhilePassing: [] })
  // A named case that passed, or that failed another check, did not witness the control.
  const onePassed = judgeControl('probe', verdictOf([failing('a.one', 'the gas limit is enough'), passed('a.two'), passed('b.three')]), undefined, byCheck)
  assert.deepEqual([onePassed.caught, onePassed.missed], [false, ['a.two fails /^pack equals the node for seed \\d+$/']])
  const otherCheck = judgeControl('probe', verdictOf([failing('a.one', 'the node has the public key'), failing('a.two', 'pack equals the node for seed 7'), passed('b.three')]), undefined, byCheck)
  assert.deepEqual([otherCheck.caught, otherCheck.missed], [false, ['a.one fails "the gas limit is enough"']])
  // A node that is gone crashes every case. That is not the control at work.
  const dead = (id: string) => ({ ...passed(id), status: 'error', checks: [], error: 'HttpRequestFailed: Request to http://127.0.0.1:1 failed' })
  const allDead = judgeControl('probe', verdictOf(ids.map(dead)), undefined, byCheck)
  assert.deepEqual([allDead.caught, allDead.missed.length], [false, 2])

  const byCrash = table({ mustFail: [{ case: 'a.one', crash: /^TezosOperationError: .*gas_exhausted\.operation/ }] })
  const crash = (error: string) => verdictOf([{ ...passed('a.one'), status: 'error', checks: [], error }, passed('a.two'), passed('b.three')])
  assert.equal(judgeControl('probe', crash('TezosOperationError: (temporary) proto.025-PsUshuai.gas_exhausted.operation'), undefined, byCrash).caught, true)
  assert.equal(judgeControl('probe', crash('HttpRequestFailed: Request to http://127.0.0.1:1 failed'), undefined, byCrash).caught, false)
  // A failed check does not stand in for the crash, even when its name reads like the error.
  assert.equal(judgeControl('probe', verdictOf([failing('a.one', 'TezosOperationError: (temporary) proto.025-PsUshuai.gas_exhausted.operation'), passed('a.two'), passed('b.three')]), undefined, byCrash).caught, false)
  assert.throws(() => judgeControl('other', both, undefined, byCheck), /Unknown control: other/)
})

test('a control without a witness, or without the baseline it needs, is never caught', () => {
  const all = verdictOf(ids.map(id => failing(id, 'x')))
  assert.equal(judgeControl('probe', all, undefined, table({})).caught, false, 'a control that names nothing proves nothing')
  const differ = table({ mustDiffer: ['a.one', 'a.two'] })
  const passing = verdictOf(ids.map(passed))
  const baseline = { 'a.one': { fee: 400 }, 'a.two': { fee: 500 } }
  assert.deepEqual(judgeControl('probe', passing, { run: { 'a.one': { fee: 300 }, 'a.two': { fee: 450 } }, baseline }, differ),
    { caught: true, missed: [], undetected: [], failed: [], differedWhilePassing: ['a.one', 'a.two'] })
  assert.throws(() => judgeControl('probe', passing, { run: baseline }, differ), /needs --baseline/)
  // Equal to the baseline, missing from the run or missing from the baseline: none of them shows a difference.
  assert.deepEqual(judgeControl('probe', passing, { run: { 'a.one': { fee: 300 }, 'a.two': { fee: 500 } }, baseline }, differ).undetected, ['a.two'])
  assert.deepEqual(judgeControl('probe', passing, { run: { 'a.one': { fee: 300 } }, baseline }, differ).undetected, ['a.two'])
  const noBaselineEntry = judgeControl('probe', passing, { run: { 'a.one': { fee: 300 }, 'a.two': { fee: 450 } }, baseline: { 'a.one': { fee: 400 } } }, differ)
  assert.deepEqual([noBaselineEntry.caught, noBaselineEntry.undetected], [false, ['a.two']])
  // Witnesses of both kinds must all be there.
  const mixed = table({ mustFail: [{ case: 'b.three', check: 'x' }], mustDiffer: ['a.one'] })
  assert.equal(judgeControl('probe', verdictOf([passed('a.one'), passed('a.two'), failing('b.three', 'x')]), { run: { 'a.one': { fee: 1 } }, baseline: { 'a.one': { fee: 2 } } }, mixed).caught, true)
  assert.equal(judgeControl('probe', verdictOf(ids.map(passed)), { run: { 'a.one': { fee: 1 } }, baseline: { 'a.one': { fee: 2 } } }, mixed).caught, false)
})

test('a control edits its file only when exactly one alternative matches exactly once', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'chain-control-test-'))
  const file = path.join(workspace, 'node_modules/@taquito/x/dist/x.umd.js')
  const two = table({ alternatives: [{ find: 'margin = 100;', replace: 'margin = 0;' }, { find: 'buffer = 100;', replace: 'buffer = 0;' }], mustFail: [{ case: 'a.one', check: 'x' }] })
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, 'const margin = 100; done();')
    const applied = await applyControl(workspace, 'probe', two)
    assert.equal(await readFile(file, 'utf8'), 'const margin = 0; done();')
    assert.deepEqual([applied.find, applied.replace, applied.mustFail], ['margin = 100;', 'margin = 0;', ['a.one fails "x"']])
    for (const source of ['const margin = 100; const other = { margin = 100; }', 'const limit = 100;', 'const margin = 100; const buffer = 100;']) {
      await writeFile(file, source)
      await assert.rejects(applyControl(workspace, 'probe', two), /does not match node_modules\/@taquito\/x\/dist\/x\.umd\.js exactly once/)
      assert.equal(await readFile(file, 'utf8'), source, 'a control that does not apply must not edit the file')
    }
    await assert.rejects(applyControl(workspace, 'other', two), /Unknown control: other/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('every pinned control names pinned cases and what must happen in them', () => {
  for (const [name, control] of Object.entries(controls)) {
    const mustDiffer = control.mustDiffer ?? []
    for (const id of [...control.mustFail.map(witness => witness.case), ...mustDiffer]) assert.ok((chainCaseIds as readonly string[]).includes(id), name + ' names unknown case ' + id)
    assert.ok(control.alternatives.length > 0)
    assert.ok(control.mustFail.length + mustDiffer.length > 0, name + ' names no case')
    for (const witness of control.mustFail) {
      const what = 'crash' in witness ? witness.crash : witness.check
      assert.ok(typeof what === 'string' ? what.length > 10 : what.source.length > 10, name + ' names its witness too loosely')
    }
  }
  assert.deepEqual(Object.fromEntries(Object.entries(controls).map(([name, control]) => [name, control.mustFail.map(witness => witness.case)])), {
    'preapply-errors-ignored': ['failwith.payloads'],
    'gas-buffer-negative': ['origination.contract', 'call.entrypoint', 'estimate.vs-actual'],
    'gas-buffer-zero': [],
    'forge-entrypoint-tag': ['offline.forge-vs-node'],
    'pack-int-tag': ['offline.pack-vs-node']
  })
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
