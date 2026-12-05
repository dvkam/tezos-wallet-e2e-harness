import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lifecycleSteps } from '../scripts/lifecycle-verdict.ts'
import { installedGraphSha256, releaseRows, releaseStatus, releaseVerdict } from '../scripts/release-verdict.ts'
import type { ReleaseEvidence, ReleasePlan } from '../scripts/release-verdict.ts'
import { sandboxVerdict } from '../scripts/sandbox-verdict.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'

const hash = 'a'.repeat(64)
const packages = [{ path: 'node_modules/demo', name: 'demo', version: '1.0.0', resolved: 'registry demo', integrity: 'sha512-demo' }]
const stable = { manifestSha256: hash, lockSha256: hash, installedSha256: installedGraphSha256(packages) }
const candidate = { ...stable, lockSha256: 'c'.repeat(64) }
const os = { type: 'Linux', release: '6.8', architecture: 'x64' }
const target: ReleasePlan['targets'][number] = {
  id: 'linux', os, node: 'v24.22.1', npm: '11.0.0', chromium: 'Chromium 100', storeBrowser: 'Chrome 100',
  graphs: { stable, candidate }, requests: 'diagnostic'
}
const plan: ReleasePlan = {
  harnessCommit: 'a'.repeat(40), sourceSha256: hash,
  pinnedWallet: { name: 'Temple', version: '2.0.34', sha256: hash },
  storeWallet: { name: 'Temple', version: '2.0.34', extensionId: 'a'.repeat(32) },
  targets: [target]
}
const noLoad = () => assert.fail('Unexpected runner load')
const clean = { status: 'clean', findings: [], canceledRequests: [] }
const health = { scope: 'post-onboarding', dapp: clean, wallet: clean, unattributed: [] }
const sandboxRun = 'aa61f857-b10b-4b87-8795-80450c6c4f8f'
const operation = 'o' + 'a'.repeat(50)
const injection = { client: 'temple', path: '/injection/operation', method: 'POST', status: 200 }
const rpc = ['temple', 'dapp'].map(client => ({ client, path: '/chains/main/chain_id', method: 'GET', status: 200 }))
const transfer = {
  workflow: 'passed', transfer: 'passed', health, rpc: [...rpc, injection], sandboxRun, chain: sandboxChain,
  confirmedTransfer: { hash: operation, receipt: { hash: operation, contents: [{ kind: 'transaction', metadata: { operation_result: { status: 'applied' } } }] } }
}

function entry(mode: string, lane = 'stable'): Extract<ReleaseEvidence, { status: 'reported' }> {
  return { row: `linux/${lane}/${mode}`, status: 'reported', evidence: ['private result.json'], inspection: 'private', directory: `${lane}-${mode}` }
}

function runner(mode: string, lane: 'stable' | 'candidate' = 'stable') {
  return {
    result: { status: 'workflow-passed', lane, scope: 'Temple ' + mode, stage: mode, os, dirtySource: false, appOrigin: 'http://127.0.0.1:1234',
      node: target.node, harnessCommit: plan.harnessCommit, sourceSha256: hash, wallet: plan.pinnedWallet,
      stats: { expected: mode === 'lifecycle' ? 3 : 1, unexpected: 0, skipped: 0, flaky: 0 } },
    graph: { ...target.graphs[lane], packages, lane, node: target.node, npm: target.npm,
      architecture: os.architecture, browser: { actual: target.chromium } }
  }
}

test('declares the complete matrix for each platform and retains missing and blocked rows', () => {
  const twin = { ...plan, targets: [...plan.targets, { ...target, id: 'ubuntu-arm', requests: 'optional' as const }] }
  const declared = releaseRows(twin)
  assert.equal(declared.length, 28)
  assert.equal(declared.filter(row => row.priority === 'required').length, 24)
  assert.equal(declared.filter(row => row.mode === 'lifecycle' && row.attempts === 3).length, 4)
  assert.equal(declared.filter(row => row.priority === 'optional').length, 2)
  const report = releaseVerdict(twin, [
    { row: 'linux/stable/shadownet-transfer', status: 'blocked', reason: 'Unresolved submission', reconciliation: ['public operation hash'] },
    entry('store-signing')
  ], noLoad)
  assert.equal(report.status, 'not-green')
  const store = report.rows.find(row => row.id === 'linux/stable/store-signing')!
  assert.equal(store.status, 'blocked')
  assert.equal(store.inputs.distribution, 'chrome-web-store')
  assert.ok(report.rows.some(row => row.status === 'unrun' && row.reasons[0] === 'No report supplied'))
  assert.deepEqual(report.rows.find(row => row.id === 'linux/stable/shadownet-transfer')?.reconciliation, ['public operation hash'])
  assert.throws(() => releaseVerdict(plan, [entry('lifecycle'), entry('lifecycle')], noLoad), /Duplicate|duplicate/)
  assert.throws(() => releaseVerdict(plan, [entry('unplanned')], noLoad), /Unknown/)
})

test('reuses lifecycle proof and rejects hosted, cross-graph or skipped attempts', () => {
  const { result, graph } = runner('lifecycle')
  const lifecycleAttempts = [0, 1, 2].map(attempt => ({
    attempt, workflow: 'passed', steps: lifecycleSteps, health, signingTypeContract: { expected: 'micheline', observed: 'micheline' }
  }))
  function row(overrides: object = {}, attestation = graph) {
    const [evaluated] = releaseVerdict(plan, [entry('lifecycle')], () => ({ result: { ...result, lifecycleAttempts, ...overrides }, graph: attestation })).rows
    assert.ok(evaluated)
    return evaluated
  }
  assert.equal(row().status, 'passed')
  assert.equal(row({ appOrigin: 'https://hosted.example' }).status, 'failed')
  assert.equal(row({}, { ...graph, lockSha256: candidate.lockSha256 }).status, 'failed')
  assert.equal(row({ stats: { ...result.stats, skipped: 1 } }).status, 'failed')
  assert.equal(row({ lifecycleAttempts: lifecycleAttempts.slice(0, 2) }).status, 'failed')
})

test('a diagnostic row cannot invalidate a required report by referencing its directory', () => {
  const lifecycle = entry('lifecycle')
  const requests = { ...entry('requests'), directory: lifecycle.directory }
  const { result, graph } = runner('lifecycle')
  const lifecycleAttempts = [0, 1, 2].map(attempt => ({
    attempt, workflow: 'passed', steps: lifecycleSteps, health, signingTypeContract: { expected: 'micheline', observed: 'micheline' }
  }))
  const load = () => ({ result: { ...result, lifecycleAttempts }, graph })
  const report = releaseVerdict(plan, [lifecycle, requests], load)
  assert.equal(report.rows.find(row => row.id === lifecycle.row)?.status, 'passed')
  assert.equal(report.rows.find(row => row.id === requests.row)?.status, 'failed')

  const duplicate = { ...lifecycle, row: 'duplicate/stable/lifecycle' }
  const duplicatePlan = { ...plan, targets: [...plan.targets, { ...target, id: 'duplicate' }] }
  const reused = releaseVerdict(duplicatePlan, [lifecycle, duplicate], load)
  for (const row of reused.rows.filter(row => [lifecycle.row, duplicate.row].includes(row.id))) {
    assert.equal(row.status, 'failed')
    assert.ok(row.reasons.includes('Runner report reused across rows'))
  }
})

test('separates applied, conflicting and unresolved operations from health and RPC evidence', () => {
  function evaluate(artifact: object, status = 'workflow-passed') {
    const { result, graph } = runner('transfer')
    const sandbox = sandboxVerdict(artifact, 'transfer')
    const evaluated = releaseVerdict(plan, [entry('transfer')], () => ({ result: { ...result, status, sandboxRun, sandbox }, graph, artifact })).rows[3]
    assert.ok(evaluated)
    return evaluated
  }
  assert.equal(evaluate(transfer).status, 'passed')
  const finding = { ...transfer, health: { ...health, wallet: { ...clean, status: 'degraded', findings: ['429'] } } }
  const unhealthy = evaluate(finding, 'workflow-passed-with-wallet-findings')
  assert.equal(unhealthy.status, 'failed')
  assert.equal(unhealthy.dimensions?.operation, 'applied')
  assert.equal(unhealthy.dimensions?.wallet, 'degraded')
  assert.equal(unhealthy.dimensions?.dapp, 'clean')
  const degradedRpc = evaluate({ ...transfer, rpc: [...transfer.rpc, { ...rpc[0]!, status: 502 }] })
  assert.equal(degradedRpc.status, 'failed')
  assert.equal(degradedRpc.dimensions?.rpc, 'degraded')
  const refusedRpc = evaluate({ ...transfer, rpc: [...transfer.rpc, { ...rpc[0]!, client: 'unknown', status: 404 }] })
  assert.equal(refusedRpc.status, 'failed')
  assert.equal(refusedRpc.dimensions?.rpc, 'degraded')
  assert.equal(refusedRpc.dimensions?.operation, 'applied')
  const conflict = evaluate({ ...transfer, confirmedTransfer: { ...transfer.confirmedTransfer, hash: 'o' + 'b'.repeat(50) } })
  assert.equal(conflict.status, 'failed')
  assert.equal(conflict.dimensions?.operation, 'conflicting')
  const unresolved = evaluate({ ...transfer, workflow: 'failed', transfer: 'failed', confirmedTransfer: undefined }, 'failed')
  assert.equal(unresolved.status, 'failed')
  assert.equal(unresolved.dimensions?.operation, 'unresolved')
})

test('rejects charted runs that reuse a Tezbox instance, even with different paths or lanes', () => {
  const submissions = [entry('network'), entry('transfer', 'candidate')]
  const report = releaseVerdict(plan, submissions, e => {
    const isTransfer = e.row.endsWith('/transfer')
    const artifact = isTransfer ? transfer : { ...transfer, transfer: 'not-run', confirmedTransfer: undefined, rpc }
    const { result, graph } = runner(isTransfer ? 'transfer' : 'network', isTransfer ? 'candidate' : 'stable')
    return { result: { ...result, sandboxRun, sandbox: sandboxVerdict(artifact, isTransfer ? 'transfer' : 'network') }, graph, artifact }
  })
  for (const submission of submissions) {
    const row = report.rows.find(row => row.id === submission.row)!
    assert.equal(row.status, 'failed')
    assert.ok(row.reasons.includes('Tezbox run reused across rows'))
  }
})

test('bounded release policy: every priority/status combination through three rows', () => {
  const statuses = ['passed', 'failed', 'blocked', 'unsupported', 'unrun']
  const priorities = ['required', 'optional', 'diagnostic'] as const
  const variants = priorities.flatMap(priority => statuses.map(status => ({ priority, status })))
  function verify(prefix: typeof variants, depth: number) {
    const required = prefix.filter(row => row.priority === 'required').map(row => row.status)
    const expected = required.length > 0 && new Set(required).size === 1 && required[0] === 'passed'
    assert.equal(releaseStatus(prefix), expected ? 'passed' : 'not-green')
    if (depth) for (const row of variants) verify([...prefix, row], depth - 1)
  }
  verify([], 3)
})
