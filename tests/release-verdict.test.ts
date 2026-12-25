import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { lifecycleSteps, lifecycleVerdict } from '../scripts/lifecycle-verdict.ts'
import { adapterSourceHashes, loadReport } from '../scripts/release-matrix.ts'
import { installedGraphSha256, releaseRows, releaseStatus, releaseVerdict } from '../scripts/release-verdict.ts'
import type { ReleaseEvidence, ReleasePlan } from '../scripts/release-verdict.ts'
import { requestsVerdict } from '../scripts/requests-verdict.ts'
import { sandboxVerdict } from '../scripts/sandbox-verdict.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'
import baseline from '../baseline.json' with { type: 'json' }
import fixture from '../fixtures/account.json' with { type: 'json' }
import { cleanKukaiAttempts, completeStats } from '../formal/kukai-fixture.ts'
import { kukaiVerdict } from '../scripts/kukai-verdict.ts'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'
import { desktopTezboxNetwork, desktopTezboxRpc } from '../lib/desktop-tezbox.ts'
import { desktopTezboxVerdict } from '../scripts/desktop-tezbox-verdict.ts'
import { desktopPins, desktopVerdict } from '../scripts/desktop-verdict.ts'
import { completeAttempts, pairedOverMatrix, pinnedArtifact } from './desktop-fixture.ts'

const validAccount = { address: fixture.address, publicKey: fixture.publicKey, network: 'mainnet' }
const validSigned = {
  requestedPayload: fixture.payload,
  response: { signature: 'edsigu4QgRjMBRfXuoMVfXDpM8uoQcBaNnjRzeAwpbNCAsKjBKkMrFu6WLud8dATuCmffABZJdT8VvnNbUFWtR2bVuty9mSPN7k', signingType: 'micheline' }
}

const hash = 'a'.repeat(64)
const packages = [{ path: 'node_modules/demo', name: 'demo', version: '1.0.0', resolved: 'registry demo', integrity: 'sha512-demo' }]
const stable = { manifestSha256: hash, lockSha256: hash, installedSha256: installedGraphSha256(packages) }
const candidate = { ...stable, lockSha256: 'c'.repeat(64) }
const os = { type: 'Linux', release: '6.8', architecture: 'x64' }
const target: ReleasePlan['targets'][number] = {
  id: 'linux', os, node: 'v24.22.1', npm: '11.0.0', chromium: 'Chromium 100', storeBrowser: 'Chrome 100',
  graphs: { stable, candidate }, requests: 'diagnostic', kukaiFilesSha256: hash
}
const plan: ReleasePlan = {
  harnessCommit: 'a'.repeat(40), sourceSha256: hash,
  adapterSourceSha256: { kukai: hash, maroni: hash, amami: hash },
  pinnedWallet: { name: 'Temple', version: '2.0.34', sha256: baseline.wallet.sha256 },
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
  assert.equal(declared.length, 80)
  assert.equal(declared.filter(row => row.priority === 'required').length, 60)
  assert.equal(declared.filter(row => row.mode === 'lifecycle' && row.attempts === 3).length, 16)
  assert.equal(declared.filter(row => row.priority === 'optional').length, 2)
  for (const lane of ['stable', 'candidate']) {
    assert.deepEqual(declared.filter(row => row.id.startsWith(`linux/${lane}/kukai/`)).map(row => row.mode),
      ['lifecycle', 'transfer', 'shadownet-transfer'])
    for (const wallet of desktopWalletNames) {
      // Three workflows over Matrix P2P, then one row for each transport no workflow drives.
      assert.deepEqual(declared.filter(row => row.id.startsWith(`linux/${lane}/${wallet}/`))
        .map(row => [row.id.split('/').at(-1), row.mode, 'transport' in row ? row.transport : undefined, row.priority, row.attempts]), [
        ['lifecycle', 'lifecycle', 'matrix-p2p', 'required', 3],
        ['transfer', 'transfer', 'matrix-p2p', 'required', 1],
        ['shadownet-transfer', 'shadownet-transfer', 'matrix-p2p', 'required', 1],
        ['walletconnect', 'unsupported-transport', 'walletconnect', 'diagnostic', 0],
        ['postmessage', 'unsupported-transport', 'postmessage', 'diagnostic', 0]
      ])
    }
  }
  assert.ok(!declared.some(row => /umami/i.test(JSON.stringify(row))), 'No release row may name Umami')
  for (const wallet of desktopWalletNames) {
    const pin = desktopPins[wallet]
    assert.deepEqual(declared.find(row => row.id === `linux/stable/${wallet}/lifecycle`)?.inputs.wallet,
      { name: pin.name, version: pin.version, sourceCommit: pin.sourceCommit, archiveSha256: pin.sha256 })
    assert.equal(declared.find(row => row.id === `linux/stable/${wallet}/lifecycle`)?.inputs.distribution, 'pinned-linux-amd64-deb')
  }
  const report = releaseVerdict(twin, [
    { row: 'linux/stable/shadownet-transfer', status: 'blocked', reason: 'Unresolved submission', reconciliation: ['public operation hash'] },
    entry('store-signing'),
    entry('kukai/transfer')
  ], noLoad)
  assert.equal(report.status, 'not-green')
  const store = report.rows.find(row => row.id === 'linux/stable/store-signing')!
  assert.equal(store.status, 'blocked')
  assert.equal(store.inputs.distribution, 'chrome-web-store')
  assert.match(report.rows.find(row => row.id === 'linux/stable/kukai/transfer')!.reasons[0]!, /variant does not qualify/)
  assert.ok(report.rows.some(row => row.status === 'unrun' && row.reasons[0] === 'No report supplied'))
  assert.deepEqual(report.rows.find(row => row.id === 'linux/stable/shadownet-transfer')?.reconciliation, ['public operation hash'])
  assert.throws(() => releaseVerdict(plan, [entry('lifecycle'), entry('lifecycle')], noLoad), /Duplicate|duplicate/)
  assert.throws(() => releaseVerdict(plan, [entry('unplanned')], noLoad), /Unknown/)
})

test('reuses lifecycle proof and rejects hosted, cross-graph or skipped attempts', () => {
  const { result, graph } = runner('lifecycle')
  const lifecycleAttempts = [0, 1, 2].map(attempt => ({
    attempt, workflow: 'passed', steps: lifecycleSteps, account: validAccount, signed: validSigned, health, signingTypeContract: { expected: 'micheline', observed: 'micheline' }
  }))
  const lifecycle = lifecycleVerdict(lifecycleAttempts, result.stats, result.wallet.sha256)
  function row(overrides: object = {}, attestation = graph, artifact: unknown = lifecycleAttempts) {
    const [evaluated] = releaseVerdict(plan, [entry('lifecycle')], () => ({
      result: { ...result, lifecycleAttempts, lifecycle, ...overrides }, graph: attestation, artifact
    })).rows
    assert.ok(evaluated)
    return evaluated
  }
  assert.equal(row().status, 'passed')
  assert.equal(row({ appOrigin: 'https://hosted.example' }).status, 'failed')
  assert.equal(row({}, { ...graph, lockSha256: candidate.lockSha256 }).status, 'failed')
  assert.equal(row({ stats: { ...result.stats, skipped: 1 } }).status, 'failed')
  assert.equal(row({ lifecycleAttempts: lifecycleAttempts.slice(0, 2) }, graph, lifecycleAttempts.slice(0, 2)).status, 'failed')
  assert.equal(row({ lifecycle: undefined }).status, 'failed')
  const tamperedAttempt = [{ ...lifecycleAttempts[0], health: { ...health, wallet: { ...clean, status: 'degraded', findings: ['429'] } } }, lifecycleAttempts[1], lifecycleAttempts[2]]
  const disagreed = row({}, graph, tamperedAttempt)
  assert.equal(disagreed.status, 'failed')
  assert.ok(disagreed.reasons.includes('Runner verdict disagrees with its artifact'))
  assert.equal(row({ lifecycleAttempts: [...lifecycleAttempts].reverse() }).status, 'passed')
})

test('a diagnostic row cannot invalidate a required report by referencing its directory', () => {
  const lifecycle = entry('lifecycle')
  const requests = { ...entry('requests'), directory: lifecycle.directory }
  const { result, graph } = runner('lifecycle')
  const lifecycleAttempts = [0, 1, 2].map(attempt => ({
    attempt, workflow: 'passed', steps: lifecycleSteps, account: validAccount, signed: validSigned, health, signingTypeContract: { expected: 'micheline', observed: 'micheline' }
  }))
  const load = () => ({ result: { ...result, lifecycleAttempts, lifecycle: lifecycleVerdict(lifecycleAttempts, result.stats, result.wallet.sha256) }, graph, artifact: lifecycleAttempts })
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

test('release lifecycle retains accepted ambient findings and rejects new findings', () => {
  const { result, graph } = runner('lifecycle')
  const endpoint = 'https://share.templewallet.com/v1/referrals-count'
  const evaluate = (detail: string) => {
    const lifecycleAttempts = [0, 1, 2].map(attempt => ({
      attempt, workflow: 'passed', steps: lifecycleSteps, account: validAccount, signed: validSigned,
      health: attempt === 0 ? { ...health, wallet: {
        ...clean, status: 'degraded', findings: [{ kind: 'http-error', detail, endpoint, method: 'GET' }]
      } } : health,
      signingTypeContract: { expected: 'micheline', observed: 'micheline' }
    }))
    const lifecycle = lifecycleVerdict(lifecycleAttempts, result.stats, result.wallet.sha256)
    return releaseVerdict(plan, [entry('lifecycle')], () => ({
      result: { ...result, status: lifecycle.status, lifecycleAttempts, lifecycle }, graph, artifact: lifecycleAttempts
    })).rows.find(row => row.id === entry('lifecycle').row)
  }
  const accepted = evaluate('400')
  assert.equal(accepted?.status, 'passed')
  assert.equal(accepted?.dimensions?.findings?.ambientService[0]?.baselined, true)
  const rejected = evaluate('429')
  assert.equal(rejected?.status, 'failed')
  assert.equal(rejected?.dimensions?.findings?.ambientService[0]?.baselined, false)
})

test('separates applied, conflicting and unresolved operations from health and RPC evidence', () => {
  function evaluate(artifact: object, status = 'workflow-passed') {
    const { result, graph } = runner('transfer')
    const sandbox = sandboxVerdict(artifact, 'transfer', plan.pinnedWallet.sha256)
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
    return { result: { ...result, sandboxRun, sandbox: sandboxVerdict(artifact, isTransfer ? 'transfer' : 'network', plan.pinnedWallet.sha256) }, graph, artifact }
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

function writeReportDir(mode: 'lifecycle' | 'requests' | 'transfer', resultOverrides: object, rawArtifacts: Record<string, unknown>, browser = target.chromium) {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-matrix-test-'))
  const sourceFiles = '{}\n'
  const pkgJson = JSON.stringify({ name: 'demo' })
  const lockJson = JSON.stringify({ lockfileVersion: 3 })
  const sha = (content: string) => createHash('sha256').update(content).digest('hex')
  writeFileSync(path.join(dir, 'source-files.json'), sourceFiles)
  writeFileSync(path.join(dir, 'package.json'), pkgJson)
  writeFileSync(path.join(dir, 'package-lock.json'), lockJson)
  const { result, graph } = runner(mode)
  const fullResult = { ...result, sourceSha256: sha(sourceFiles), ...resultOverrides }
  const fullGraph = { ...graph, manifestSha256: sha(pkgJson), lockSha256: sha(lockJson), browser: { actual: browser } }
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(fullResult))
  writeFileSync(path.join(dir, 'installed-graph.json'), JSON.stringify(fullGraph))
  for (const [relPath, content] of Object.entries(rawArtifacts)) {
    const abs = path.join(dir, relPath)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, JSON.stringify(content))
  }
  const targetPlan: ReleasePlan = {
    ...plan,
    sourceSha256: sha(sourceFiles),
    adapterSourceSha256: { kukai: sha(sourceFiles), maroni: sha(sourceFiles), amami: sha(sourceFiles) },
    targets: [{
      ...target,
      chromium: browser,
      graphs: {
        ...target.graphs,
        stable: { manifestSha256: sha(pkgJson), lockSha256: sha(lockJson), installedSha256: stable.installedSha256 }
      }
    }]
  }
  return { dir, targetPlan, fullResult }
}

test('adapter source hashes match the snapshot format and include the selected Playwright config', () => {
  const { dir } = writeReportDir('lifecycle', {}, {})
  try {
    const readConfig = (name: string) => Buffer.from('contents of ' + name)
    const hashes = adapterSourceHashes(path.join(dir, 'source-files.json'), readConfig)
    assert.notEqual(hashes.kukai, hashes.maroni)
    // Every desktop wallet runs from the same snapshot, because they share one Playwright config.
    assert.equal(hashes.maroni, hashes.amami)
    assert.deepEqual(Object.keys(hashes), ['kukai', ...desktopWalletNames])
    for (const wallet of ['kukai', ...desktopWalletNames]) {
      const config = `playwright.${wallet === 'kukai' ? 'kukai' : 'desktop'}.config.ts`
      const bytes = readConfig(config)
      const snapshot = JSON.stringify({ [config]: createHash('sha256').update(bytes).digest('hex') }, null, 2) + '\n'
      assert.equal(hashes[wallet], createHash('sha256').update(snapshot).digest('hex'))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Maroni requires raw attempts with matching pinned artifact verification before and after the run', () => {
  const attempts = completeAttempts('maroni')
  const artifact = attempts[0]!.artifact
  const lifecycle = desktopVerdict('maroni', attempts, completeStats)
  const files = Object.fromEntries(attempts.map(attempt => [`artifacts/maroni-attempt-${attempt.attempt}/measurement.json`, attempt]))
  const { dir, targetPlan, fullResult } = writeReportDir('lifecycle',
    { status: lifecycle.status, wallet: 'maroni', attempts, lifecycle, artifact, artifactAfter: artifact }, files, 'Chromium 148.0.7778.0')
  const submission = { ...entry('maroni/lifecycle'), directory: dir }
  const evaluate = (row = submission) => releaseVerdict(targetPlan, [row], e => loadReport(e.directory)).rows.find(found => found.id === row.row)!
  const mismatch = ['Raw artifact provenance does not match the declared wallet']
  try {
    assert.equal(evaluate().status, 'passed')
    // The same report cannot qualify the other desktop wallet's row.
    assert.equal(evaluate({ ...entry('amami/lifecycle'), directory: dir }).status, 'failed')
    for (const variant of [
      { ...artifact, distribution: 'forked-linux-deb', qualifiesPublished: false },
      pinnedArtifact('amami'),
      { ...artifact, name: 'Umami' }
    ]) {
      writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...fullResult, artifact: variant, artifactAfter: variant }))
      assert.deepEqual(evaluate().reasons, mismatch)
    }
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...fullResult, artifactAfter: { ...artifact, executableSha256: hash } }))
    assert.deepEqual(evaluate().reasons, mismatch)
    // A report under the retired wallet name is not an adapter report at all.
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...fullResult, wallet: 'umami' }))
    assert.deepEqual(evaluate().reasons, ['Error: Expected three lifecycle runner evidence directories'])

    attempts[1]!.artifact = { ...artifact, extractedTreeSha256: hash }
    writeFileSync(path.join(dir, 'artifacts/maroni-attempt-1/measurement.json'), JSON.stringify(attempts[1]))
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...fullResult, attempts, lifecycle: desktopVerdict('maroni', attempts, completeStats) }))
    assert.deepEqual(evaluate().reasons, mismatch)

    rmSync(path.join(dir, 'artifacts/maroni-attempt-1/measurement.json'))
    assert.equal(evaluate().status, 'failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an Amami row passes on complete Amami evidence and fails on the wallet findings Amami produces', () => {
  const attempts = completeAttempts('amami')
  const artifact = attempts[0]!.artifact
  const report = (values: unknown[]) => {
    const lifecycle = desktopVerdict('amami', values, completeStats)
    const files = Object.fromEntries(values.map((attempt, index) => [`artifacts/amami-attempt-${index}/measurement.json`, attempt]))
    return writeReportDir('lifecycle',
      { status: lifecycle.status, wallet: 'amami', attempts: values, lifecycle, artifact, artifactAfter: artifact }, files, 'Chromium 148.0.7778.0')
  }
  const evaluate = (dir: string, targetPlan: ReleasePlan, row = 'amami/lifecycle') => {
    const submission = { ...entry(row), directory: dir }
    return releaseVerdict(targetPlan, [submission], e => loadReport(e.directory)).rows.find(found => found.id === submission.row)!
  }
  const clean = report(attempts)
  // The refused second room invite is a POST. It cannot be baselined and blocks the row.
  const invite = { kind: 'http', method: 'POST', status: 403, url: 'https://beacon-node-5.octez.io/_matrix/client/r0/rooms/!room%3Abeacon-node-5.octez.io/invite' }
  const degraded = report(attempts.map((attempt, index) => index === 1
    ? { ...attempt, health: { ...attempt.health, wallet: { status: 'degraded', findings: [invite], canceledRequests: [] } } }
    : attempt))
  try {
    assert.equal(evaluate(clean.dir, clean.targetPlan).status, 'passed')
    assert.equal(evaluate(clean.dir, clean.targetPlan, 'maroni/lifecycle').status, 'failed')
    const blocked = evaluate(degraded.dir, degraded.targetPlan)
    assert.equal(blocked.status, 'failed')
    assert.deepEqual(blocked.reasons, ['Runner did not report a clean workflow pass'])
    assert.equal(blocked.dimensions?.status, 'workflow-passed-with-wallet-findings')
  } finally {
    rmSync(clean.dir, { recursive: true, force: true })
    rmSync(degraded.dir, { recursive: true, force: true })
  }
})

test('transports that no workflow drives are explicit unsupported rows that no report can fill', () => {
  const unsupported = ['walletconnect', 'postmessage'].flatMap(transport => desktopWalletNames.map(wallet => `linux/stable/${wallet}/${transport}`))
  const report = releaseVerdict(plan, [{ ...entry('maroni/walletconnect'), directory: 'anything' }], noLoad)
  for (const id of unsupported) {
    const row = report.rows.find(found => found.id === id)!
    assert.equal(row.status, 'unsupported')
    assert.equal(row.priority, 'diagnostic')
    assert.match(row.reasons[0]!, id.endsWith('walletconnect') ? /no WalletConnect workflow/ : /cannot receive Beacon postMessage/)
  }
  // They are visible in every verdict and never decide it.
  assert.equal(releaseStatus([{ priority: 'required', status: 'passed' }, { priority: 'diagnostic', status: 'unsupported' }]), 'passed')
  const blocked = releaseVerdict(plan, [entry('maroni/shadownet-transfer'), entry('amami/shadownet-transfer')], noLoad)
  for (const wallet of ['Maroni', 'Amami']) {
    assert.deepEqual(blocked.rows.find(row => row.id === `linux/stable/${wallet.toLowerCase()}/shadownet-transfer`)?.reasons,
      ['No bounded Shadownet transfer runner exists for ' + wallet])
  }
})

function tezboxEvidence(wallet: (typeof desktopWalletNames)[number], runId: string) {
  const artifact = pinnedArtifact(wallet)
  const { health } = completeAttempts(wallet)[0]!
  const rpcUrl = desktopTezboxRpc(wallet)
  const address = 'address'
  const publicKey = 'key'
  const applied = { metadata: { operation_result: { status: 'applied' } }, source: address }
  const walletRpc = '/chains/main/blocks/head/header'
  const raw = {
    wallet: wallet as string, artifact, runId, workflow: 'passed', address, publicKey,
    walletRuntimeVersion: 'Electron', consumerBrowserVersion: '148.0.7778.0',
    walletEndpoints: ['https://' + artifact.relayHosts[0] + '/_matrix/client/r0/sync'],
    httpsProxy: { host: 'tezbox.test', address: '127.0.0.1', port: 41234 },
    transport: pairedOverMatrix(wallet, 1),
    network: { name: desktopTezboxNetwork, rpcUrl, walletRpc },
    permission: { value: { address, publicKey, network: { name: desktopTezboxNetwork, rpcUrl, type: 'custom' }, scopes: ['operation_request'] } },
    requests: ['permission', 'reject-transfer', 'transfer'].map((action, index) => ({ action, requestId: String(index), responseId: String(index) })),
    rpc: [
      { client: wallet as string, path: walletRpc, method: 'GET', status: 200 },
      { client: 'dapp', path: '/chains/main/chain_id', method: 'GET', status: 200 },
      { client: 'dapp', path: '/chains/main/blocks/0/hash', method: 'GET', status: 200 },
      { client: wallet as string, path: '/injection/operation', method: 'POST', status: 200 }
    ],
    rejection: { code: 'ABORTED_ERROR', injectionAttempts: 0, recipientBalance: '1000000' },
    transfer: { hash: operation, level: 80, recipientBefore: '1000000', recipientAfter: '1100000', receipt: { hash: operation, contents: [
      { ...applied, kind: 'reveal', public_key: publicKey },
      { ...applied, kind: 'transaction', destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez) }
    ] } },
    health, secretScan: { status: 'passed' }, cleanupErrors: []
  }
  return { artifact, raw }
}

test('a desktop wallet Tezbox transfer row is recomputed from its one raw measurement', () => {
  const stats = { expected: 1, unexpected: 0, skipped: 0, flaky: 0 }
  const { artifact, raw } = tezboxEvidence('maroni', sandboxRun)
  const transferVerdict = desktopTezboxVerdict('maroni', [raw], stats, sandboxRun, artifact)
  assert.deepEqual(transferVerdict, { status: 'workflow-passed', reasons: [] })
  const directory = 'artifacts/maroni-tezbox-Maroni-adds-the-HTTPS-Tezbox-network/measurement.json'
  const base = { status: 'workflow-passed', wallet: 'maroni', sandboxRun, attempts: [raw], transfer: transferVerdict, artifact, artifactAfter: artifact, stats }
  const { dir, targetPlan, fullResult } = writeReportDir('transfer', base, { [directory]: raw }, 'Chromium 148.0.7778.0')
  const evaluate = (row = 'maroni/transfer') => {
    const submission = { ...entry(row), directory: dir }
    return releaseVerdict(targetPlan, [submission], e => loadReport(e.directory)).rows.find(found => found.id === submission.row)!
  }
  const rewrite = (result: object, measurement: unknown = raw) => {
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...fullResult, ...result }))
    writeFileSync(path.join(dir, directory), JSON.stringify(measurement))
  }
  try {
    const passed = evaluate()
    assert.equal(passed.status, 'passed')
    assert.equal(passed.hash, operation)
    assert.equal(passed.sandboxRun, sandboxRun)
    assert.deepEqual([passed.dimensions?.operation, passed.dimensions?.rpc, passed.dimensions?.protocol], ['applied', 'clean', 'passed'])
    assert.equal(passed.dimensions && 'transport' in passed.dimensions ? passed.dimensions.transport : undefined, 'matrix-p2p')
    // The report belongs to Maroni's transfer row only.
    assert.equal(evaluate('amami/transfer').status, 'failed')
    assert.equal(evaluate('maroni/lifecycle').status, 'failed')

    // A raw measurement that no longer matches what the runner judged.
    rewrite({}, { ...raw, transfer: { ...raw.transfer, recipientAfter: '1100001' } })
    assert.ok(evaluate().reasons.includes('Runner verdict disagrees with its artifact'))
    // A runner that reported a pass over evidence that fails when recomputed.
    const unpaired = { ...raw, transport: { kind: 'matrix-p2p', pairings: [] } }
    rewrite({ attempts: [unpaired] }, unpaired)
    const recomputed = evaluate()
    assert.equal(recomputed.status, 'failed')
    assert.ok(recomputed.reasons.includes('Runner verdict disagrees with its artifact'))
    assert.ok(recomputed.reasons.includes('Runner did not report a clean workflow pass'))
    assert.equal(recomputed.dimensions?.operation, 'not-proven')
    // The artifact changed during the run, or is another wallet's.
    rewrite({ artifactAfter: { ...artifact, executableSha256: hash } })
    assert.ok(evaluate().reasons.includes('Raw artifact provenance does not match the declared wallet'))
    rewrite({ artifact: pinnedArtifact('amami'), artifactAfter: pinnedArtifact('amami') })
    assert.equal(evaluate().status, 'failed')
    // The runner did not record a fresh chain.
    rewrite({ sandboxRun: undefined })
    assert.deepEqual(evaluate().reasons, ['Missing or malformed runner evidence'])
    rewrite({})
    assert.equal(evaluate().status, 'passed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('two desktop wallet transfer rows cannot share one Tezbox chain', () => {
  const stats = { expected: 1, unexpected: 0, skipped: 0, flaky: 0 }
  const reports = desktopWalletNames.map(wallet => {
    const { artifact, raw } = tezboxEvidence(wallet, sandboxRun)
    const transferVerdict = desktopTezboxVerdict(wallet, [raw], stats, sandboxRun, artifact)
    const file = `artifacts/${wallet}-tezbox-transfer/measurement.json`
    return writeReportDir('transfer',
      { status: transferVerdict.status, wallet, sandboxRun, attempts: [raw], transfer: transferVerdict, artifact, artifactAfter: artifact, stats },
      { [file]: raw }, 'Chromium 148.0.7778.0')
  })
  try {
    const submissions = desktopWalletNames.map((wallet, index) => ({ ...entry(wallet + '/transfer'), directory: reports[index]!.dir }))
    const rows = releaseVerdict(reports[0]!.targetPlan, submissions, e => loadReport(e.directory)).rows
      .filter(row => submissions.some(submission => submission.row === row.id))
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(row.status, 'failed')
      assert.ok(row.reasons.includes('Tezbox run reused across rows'))
    }
  } finally {
    for (const report of reports) rmSync(report.dir, { recursive: true, force: true })
  }
})

test('Kukai checks each raw build manifest and rejects hosted or mismatched evidence', () => {
  const files = [{ path: 'dist/main.js', sha256: hash, bytes: 123 }]
  const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const original = cleanKukaiAttempts()
  const manifest = { kind: 'production-source-build', sourceCommit: original[0].artifact.sourceCommit,
    provenance: 'clean-install-and-upstream-build', buildNode: 'v22.23.4', files }
  const artifact = { ...original[0].artifact, files: files.length, provenance: manifest.provenance,
    manifestSha256: sha(manifest), filesSha256: sha(files) }
  const attempts = original.map(value => ({ ...value, wallet: 'kukai', picker: 'p2p', artifact }))
  const raw = Object.fromEntries(attempts.flatMap(attempt => [
    [`artifacts/kukai-attempt-${attempt.attempt}/measurement.json`, attempt],
    [`artifacts/kukai-attempt-${attempt.attempt}/artifact.json`, manifest]
  ]))
  const lifecycle = kukaiVerdict(attempts, completeStats)
  const { dir, targetPlan, fullResult } = writeReportDir('lifecycle', {
    status: lifecycle.status, wallet: 'kukai', walletOrigin: 'http://127.0.0.1:4321', attempts, lifecycle, artifact, artifactAfter: artifact
  }, raw, 'Chromium ' + original[0].browserVersion)
  targetPlan.targets[0]!.kukaiFilesSha256 = artifact.filesSha256
  const submission = { ...entry('kukai/lifecycle'), directory: dir }
  const evaluate = () => releaseVerdict(targetPlan, [submission], e => loadReport(e.directory)).rows.find(row => row.id === submission.row)!
  try {
    assert.equal(evaluate().status, 'failed')
    assert.ok(evaluate().reasons.includes('No ambient baseline matches the wallet artifact'))
    assert.ok(!evaluate().reasons.includes('Raw artifact provenance does not match the declared wallet'))
    const manifestPath = path.join(dir, 'artifacts/kukai-attempt-1/artifact.json')
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, files: [{ ...files[0], bytes: 124 }] }))
    assert.ok(evaluate().reasons.includes('Raw artifact provenance does not match the declared wallet'))
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...fullResult, distribution: 'hosted' }))
    assert.deepEqual(evaluate().reasons, ['Missing or malformed runner evidence'])
    writeFileSync(path.join(dir, 'result.json'), JSON.stringify(fullResult))
    rmSync(manifestPath)
    assert.equal(evaluate().status, 'failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadReport reopens raw lifecycle measurement.json files and rejects tampering or missing attempts', () => {
  const attempts = [0, 1, 2].map(attempt => ({
    attempt, workflow: 'passed', steps: lifecycleSteps, account: validAccount, signed: validSigned, health, signingTypeContract: { expected: 'micheline', observed: 'micheline' }
  }))
  const lifecycle = lifecycleVerdict(attempts, runner('lifecycle').result.stats, plan.pinnedWallet.sha256)
  const rawArtifacts = {
    'artifacts/temple-attempt-0/measurement.json': attempts[0],
    'artifacts/temple-attempt-1/measurement.json': attempts[1],
    'artifacts/temple-attempt-2/measurement.json': attempts[2]
  }
  const { dir, targetPlan } = writeReportDir('lifecycle', { lifecycleAttempts: attempts, lifecycle }, rawArtifacts)
  try {
    const ok = releaseVerdict(targetPlan, [{ ...entry('lifecycle'), directory: dir }], e => loadReport(e.directory))
    assert.equal(ok.rows.find(row => row.id === 'linux/stable/lifecycle')?.status, 'passed')

    // Tamper with one raw measurement.json on disk so it disagrees with result.json
    writeFileSync(
      path.join(dir, 'artifacts/temple-attempt-1/measurement.json'),
      JSON.stringify({ ...attempts[1], health: { ...health, wallet: { ...clean, status: 'degraded', findings: ['429'] } } })
    )
    const tampered = releaseVerdict(targetPlan, [{ ...entry('lifecycle'), directory: dir }], e => loadReport(e.directory))
    const tamperedRow = tampered.rows.find(row => row.id === 'linux/stable/lifecycle')!
    assert.equal(tamperedRow.status, 'failed')
    assert.ok(tamperedRow.reasons.includes('Runner verdict disagrees with its artifact'))

    // Missing one attempt directory fails closed
    rmSync(path.join(dir, 'artifacts/temple-attempt-2'), { recursive: true, force: true })
    assert.throws(() => loadReport(dir), /Expected three lifecycle runner evidence directories/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadReport reopens raw requests.json and rejects tampering against result.json', () => {
  const rawRequests = {
    workflow: 'passed',
    observations: [
      { request: 'sign-raw', status: 'passed', signatureVerified: true },
      { request: 'sign-operation', status: 'passed', signatureVerified: true },
      { request: 'operation-rejected', status: 'rejected', error: { name: 'AbortedBeaconError', code: 'ABORTED_ERROR' } }
    ],
    health
  }
  const requests = requestsVerdict(rawRequests)
  const { dir, targetPlan } = writeReportDir(
    'requests',
    { requests },
    { 'artifacts/temple-requests-0/requests.json': rawRequests }
  )
  try {
    const ok = releaseVerdict(targetPlan, [{ ...entry('requests'), directory: dir }], e => loadReport(e.directory))
    assert.equal(ok.rows.find(row => row.id === 'linux/stable/requests')?.status, 'passed')

    // Tamper with raw requests.json on disk to report a failed signature verification
    writeFileSync(
      path.join(dir, 'artifacts/temple-requests-0/requests.json'),
      JSON.stringify({
        ...rawRequests,
        observations: [
          { request: 'sign-raw', status: 'passed', signatureVerified: false },
          rawRequests.observations[1],
          rawRequests.observations[2]
        ]
      })
    )
    const tampered = releaseVerdict(targetPlan, [{ ...entry('requests'), directory: dir }], e => loadReport(e.directory))
    const tamperedRow = tampered.rows.find(row => row.id === 'linux/stable/requests')!
    assert.equal(tamperedRow.status, 'failed')
    assert.ok(tamperedRow.reasons.includes('Runner verdict disagrees with its artifact'))

    // Missing raw requests.json directory fails closed
    rmSync(path.join(dir, 'artifacts/temple-requests-0'), { recursive: true, force: true })
    assert.throws(() => loadReport(dir), /Expected one runner evidence directory/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
