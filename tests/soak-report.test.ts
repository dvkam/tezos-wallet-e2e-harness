import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { lifecycleSteps, templeLifecycleReport } from '../scripts/lifecycle-verdict.ts'
import { loadReport } from '../scripts/release-matrix.ts'
import { installedGraphSha256, releaseVerdict, type ReleaseEvidence, type ReleasePlan } from '../scripts/release-verdict.ts'
import { describeSoak, percentiles, soakNote, soakReport } from '../scripts/soak-report.ts'
import baseline from '../baseline.json' with { type: 'json' }
import fixture from '../fixtures/account.json' with { type: 'json' }

const signature = 'edsigu4QgRjMBRfXuoMVfXDpM8uoQcBaNnjRzeAwpbNCAsKjBKkMrFu6WLud8dATuCmffABZJdT8VvnNbUFWtR2bVuty9mSPN7k'
const clean = { status: 'clean', findings: [] as unknown[], canceledRequests: [] }
const verify = { kind: 'http-error', detail: '404', endpoint: 'https://share.templewallet.com/v1/verify', method: 'GET' }
const coingecko = { kind: 'http-error', detail: '429', endpoint: 'https://api.coingecko.com/api/v3/simple/price', method: 'GET' }
const referral = { kind: 'http-error', detail: '400', endpoint: 'https://share.templewallet.com/v1/referrals-count', method: 'GET' }

// One measurement as the Temple spec writes it. Every step takes base + its index, in milliseconds.
function attempt(index: number, base: number, wallet: unknown[] = [], failAt?: number) {
  const steps = failAt === undefined ? lifecycleSteps : lifecycleSteps.slice(0, failAt + 1)
  return {
    attempt: index, workflow: failAt === undefined ? 'passed' : 'failed',
    steps: failAt === undefined ? [...lifecycleSteps] : lifecycleSteps.slice(0, failAt),
    stepResults: steps.map((step, position) => ({
      step, startedAt: '2026-12-25T08:00:00.000Z', durationMs: position === failAt ? 30_000 : base + position,
      ...(position === failAt ? { status: 'failed', error: 'Error: expect(received).toEqual(expected)\n\n-   "status": "passed",\n+   "status": "pending",' } : { status: 'passed' })
    })),
    account: { address: fixture.address, publicKey: fixture.publicKey, network: 'mainnet' },
    signed: { requestedPayload: fixture.payload, response: { signature, signingType: 'micheline' } },
    signingTypeContract: { expected: 'micheline', observed: 'micheline' },
    health: { scope: 'post-onboarding', dapp: clean, wallet: { ...clean, status: wallet.length ? 'degraded' : 'clean', findings: wallet }, unattributed: [] }
  }
}
function run(directory: string, attempts: ReturnType<typeof attempt>[], overrides: Record<string, unknown> = {}) {
  const passed = attempts.filter(item => item.workflow === 'passed').length
  const stats = { expected: passed, unexpected: attempts.length - passed, skipped: 0, flaky: 0 }
  return {
    directory,
    report: {
      schemaVersion: 1, runId: 'run-' + directory, status: 'failed', lane: 'candidate', scope: 'Temple lifecycle',
      harnessCommit: 'a'.repeat(40), sourceSha256: 'b'.repeat(64), dirtySource: false, startedAt: '2026-12-25T08:00:00.000Z', durationMs: 1000,
      wallet: { name: 'Temple', sha256: baseline.wallet.sha256 }, stats, lifecycleAttempts: attempts,
      lifecycle: templeLifecycleReport(attempts, stats, baseline.wallet.sha256, attempts.length),
      ...overrides
    }
  }
}

test('percentiles use observed values by nearest rank', () => {
  assert.equal(percentiles([]), null)
  assert.deepEqual(percentiles([7]), { samples: 1, min: 7, p50: 7, p90: 7, p95: 7, max: 7 })
  assert.deepEqual(percentiles([5, 1, 4, 2, 3, 10, 9, 8, 7, 6]), { samples: 10, min: 1, p50: 5, p90: 9, p95: 10, max: 10 })
  assert.deepEqual(percentiles(Array.from({ length: 20 }, (_, index) => index + 1)), { samples: 20, min: 1, p50: 10, p90: 18, p95: 19, max: 20 })
})

test('a soak report aggregates any attempt count across runs', () => {
  const first = run('/reports/temple-lifecycle-first', [
    attempt(0, 1000, [verify, referral]), attempt(1, 2000, [verify]), attempt(2, 3000, [verify, coingecko]),
    attempt(3, 4000, [verify], 6), attempt(4, 5000, [verify])
  ])
  const second = run('/reports/temple-lifecycle-second', [attempt(0, 6000, [verify]), attempt(1, 7000, [verify], 6), attempt(2, 8000, [verify])])
  const soak = soakReport([first, second])
  assert.deepEqual({ kind: soak.kind, qualifies: soak.qualifies, note: soak.note, wallet: soak.wallet, lane: soak.lane },
    { kind: 'soak', qualifies: false, note: soakNote, wallet: 'temple', lane: 'candidate' })
  assert.deepEqual(soak.attempts, { total: 8, passed: 6, failed: 2, passRate: 0.75, measured: 8 })
  assert.deepEqual(soak.runs.map(item => [item.directory, item.attempts.total, item.attempts.passed, item.walletArtifact]), [
    ['temple-lifecycle-first', 5, 4, baseline.wallet.sha256], ['temple-lifecycle-second', 3, 2, baseline.wallet.sha256]
  ])
  assert.equal(soak.sameSource, true)

  // Step 0 passed in all eight attempts with durations 1000..8000.
  assert.deepEqual(soak.steps[0], {
    step: lifecycleSteps[0], passed: 8, failed: 0, untimed: 0,
    durationMs: { samples: 8, min: 1000, p50: 4000, p90: 8000, p95: 8000, max: 8000 }, failedDurationMs: null
  })
  const last = soak.steps.at(-1)!
  assert.deepEqual([last.step, last.passed, last.failed], [lifecycleSteps[6], 6, 2])
  assert.deepEqual(last.failedDurationMs, { samples: 2, min: 30_000, p50: 30_000, p90: 30_000, p95: 30_000, max: 30_000 })
  // A passed attempt sums its seven steps: 7 * base + 21.
  assert.deepEqual(soak.attemptDurationMs, { samples: 6, min: 7021, p50: 21_021, p90: 56_021, p95: 56_021, max: 56_021 })

  assert.equal(soak.failures.length, 1)
  assert.deepEqual({ ...soak.failures[0], fingerprint: undefined }, {
    fingerprint: undefined, step: lifecycleSteps[6], error: 'Error: expect(received).toEqual(expected)',
    detail: ['- "status": "passed",', '+ "status": "pending",'], count: 2, runs: 2, attemptRate: 0.25
  })

  const byEndpoint = Object.fromEntries(soak.findings.map(group => [group.endpoint, group]))
  assert.deepEqual([byEndpoint[verify.endpoint]!.attemptsAffected, byEndpoint[verify.endpoint]!.presence, byEndpoint[verify.endpoint]!.runs], [8, 'every-attempt', 2])
  assert.deepEqual([byEndpoint[coingecko.endpoint]!.attemptsAffected, byEndpoint[coingecko.endpoint]!.attemptRate, byEndpoint[coingecko.endpoint]!.presence], [1, 0.125, 'intermittent'])
  assert.equal(byEndpoint[referral.endpoint]!.blocking, false)
  assert.deepEqual(soak.ambientDrift.origins, [
    { origin: 'https://share.templewallet.com', statuses: { 400: 1, 404: 8 }, endpoints: 2, attemptsAffected: 8, attemptRate: 1, rateLimited: false, baselined: 'some' },
    { origin: 'https://api.coingecko.com', statuses: { 429: 1 }, endpoints: 1, attemptsAffected: 1, attemptRate: 0.125, rateLimited: true, baselined: 'none' }
  ])
  assert.deepEqual([soak.ambientDrift.everyAttempt.length, soak.ambientDrift.intermittent.length, soak.ambientDrift.unbaselined, soak.ambientDrift.baselined], [1, 2, 2, 1])

  const lines = describeSoak(soak)
  assert.equal(lines[0], 'Soak, temple candidate: 6 of 8 attempts passed (75.0%) in 2 runs')
  assert.equal(lines[1], soakNote)
  assert.ok(lines.includes('Ambient https://api.coingecko.com: 1 of 8 attempts, 1 endpoint, status 429 x1, baselined: none'))
  assert.ok(lines.some(line => line.startsWith('Failure fp1-') && line.includes(': 2 of 8 attempts at "' + lifecycleSteps[6] + '"')))
})

test('a soak report refuses mixed rows and reports that are not lifecycle runs', () => {
  const candidate = run('/reports/a', [attempt(0, 1000)])
  assert.throws(() => soakReport([]), /at least one/)
  assert.throws(() => soakReport([candidate, run('/reports/b', [attempt(0, 1000)], { lane: 'stable' })]), /one wallet, distribution and lane/)
  assert.throws(() => soakReport([candidate, run('/reports/c', [attempt(0, 1000)], { wallet: 'kukai' })]), /one wallet, distribution and lane/)
  assert.throws(() => soakReport([{ directory: '/reports/check', report: { status: 'harness-checks-passed', lane: 'candidate' } }]), /Not a lifecycle run report/)
  assert.equal(soakReport([candidate, run('/reports/d', [attempt(0, 1000)], { sourceSha256: 'c'.repeat(64) })]).sameSource, false)
})

test('attempts that Playwright failed count as failed, with or without a measurement', () => {
  const stats = (expected: number, unexpected: number) => ({ stats: { expected, unexpected, skipped: 0, flaky: 0 } })
  // Three attempts ran and failed. One hit its time limit and left no measurement.
  const lost = soakReport([run('/reports/lost', [attempt(0, 1000, [verify], 6), attempt(2, 1000, [verify], 6)], stats(0, 3))])
  assert.deepEqual(lost.attempts, { total: 3, passed: 0, failed: 3, passRate: 0, measured: 2 })
  assert.equal(lost.findings[0]!.presence, 'every-attempt')
  assert.ok(describeSoak(lost).includes('Run lost: 0 of 3 passed, status failed, 1 failed without a measurement'))
  // Every measurement says passed, but one attempt failed after its last step.
  const late = soakReport([run('/reports/late', [attempt(0, 1000), attempt(1, 1000), attempt(2, 1000)], stats(2, 1))])
  assert.deepEqual(late.attempts, { total: 3, passed: 2, failed: 1, passRate: 0.6667, measured: 3 })
  assert.ok(describeSoak(late).includes('Run late: 2 of 3 passed, status failed, 1 failed in Playwright although the measurement says passed'))
  // One run with a surplus never makes up for another run's failure.
  const both = soakReport([run('/reports/late', [attempt(0, 1000), attempt(1, 1000)], stats(1, 1)), run('/reports/fine', [attempt(0, 1000)])])
  assert.deepEqual([both.attempts.total, both.attempts.passed], [3, 2])
  const old = run('/reports/old', [attempt(0, 1000)], { stats: undefined })
  assert.ok(describeSoak(soakReport([old])).includes('Run old: 1 of 1 passed, status failed, no Playwright counts'))
})

test('a soak report refuses the same run twice and never replaces a file', () => {
  const one = run('/reports/one', [attempt(0, 1000)])
  assert.throws(() => soakReport([one, one]), /same run is given twice/)
  assert.throws(() => soakReport([one, { directory: '/copies/one-again', report: one.report }]), /same run is given twice/)
  assert.throws(() => soakReport([one, run('/reports/hosted', [attempt(0, 1000)], { distribution: 'hosted' })]), /one wallet, distribution and lane/)
  const directory = mkdtempSync(path.join(tmpdir(), 'soak-out-'))
  try {
    const result = path.join(directory, 'result.json')
    writeFileSync(result, JSON.stringify(one.report))
    const write = (out: string) => spawnSync(process.execPath, ['scripts/soak-report.ts', directory, '--out', out], { encoding: 'utf8' })
    const refused = write(result)
    assert.equal(refused.status, 2)
    assert.match(refused.stderr, /EEXIST/)
    assert.equal(readFileSync(result, 'utf8'), JSON.stringify(one.report))
    assert.equal(write(path.join(directory, 'soak.json')).status, 0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('measurements without step timing count toward the pass rate but not the percentiles', () => {
  const untimed = attempt(1, 9000)
  const old = { ...untimed, stepResults: untimed.stepResults.map(({ step, status }) => ({ step, status })) }
  const soak = soakReport([run('/reports/mixed', [attempt(0, 1000), old as never])])
  assert.deepEqual(soak.attempts, { total: 2, passed: 2, failed: 0, passRate: 1, measured: 2 })
  assert.deepEqual([soak.steps[0]!.passed, soak.steps[0]!.untimed, soak.steps[0]!.durationMs?.samples], [2, 1, 1])
  assert.equal(soak.attemptDurationMs?.samples, 1)
  assert.ok(describeSoak(soak).some(line => line.includes('2 passed, 0 failed, 1 without timing, p50 1.0 s')))
})

// The release matrix must keep qualification at exactly three clean attempts.
const hash = (content: string) => createHash('sha256').update(content).digest('hex')
const packages = [{ path: 'node_modules/demo', name: 'demo', version: '1.0.0', resolved: 'registry demo', integrity: 'sha512-demo' }]
const os = { type: 'Linux', release: '6.8', architecture: 'x64' }

function reportDirectory(count: number) {
  const directory = mkdtempSync(path.join(tmpdir(), 'soak-matrix-'))
  const files = { 'source-files.json': '{}\n', 'package.json': '{"name":"demo"}', 'package-lock.json': '{"lockfileVersion":3}' }
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(directory, name), content)
  const graph = { manifestSha256: hash(files['package.json']), lockSha256: hash(files['package-lock.json']), installedSha256: installedGraphSha256(packages) }
  const plan: ReleasePlan = {
    harnessCommit: 'a'.repeat(40), sourceSha256: hash(files['source-files.json']),
    adapterSourceSha256: { kukai: 'a'.repeat(64), maroni: 'a'.repeat(64), amami: 'a'.repeat(64) },
    pinnedWallet: { name: 'Temple', version: '2.0.34', sha256: baseline.wallet.sha256 },
    storeWallet: { name: 'Temple', version: '2.0.34', extensionId: 'a'.repeat(32) },
    targets: [{ id: 'linux', os, node: 'v24.22.1', npm: '11.0.0', chromium: 'Chromium 100', storeBrowser: 'Chrome 100',
      graphs: { stable: graph, candidate: graph }, kukaiFilesSha256: 'a'.repeat(64) }]
  }
  const attempts = Array.from({ length: count }, (_, index) => attempt(index, 1000))
  const stats = { expected: count, unexpected: 0, skipped: 0, flaky: 0 }
  const lifecycle = templeLifecycleReport(attempts, stats, baseline.wallet.sha256, count)
  assert.equal(lifecycle.status, 'workflow-passed')
  writeFileSync(path.join(directory, 'result.json'), JSON.stringify({
    status: 'workflow-passed', lane: 'stable', scope: 'Temple lifecycle', stage: 'lifecycle', os, dirtySource: false,
    appOrigin: 'http://127.0.0.1:1234', node: 'v24.22.1', harnessCommit: plan.harnessCommit, sourceSha256: plan.sourceSha256,
    wallet: plan.pinnedWallet, stats, lifecycleAttempts: attempts, lifecycle
  }))
  writeFileSync(path.join(directory, 'installed-graph.json'), JSON.stringify({
    ...graph, packages, lane: 'stable', node: 'v24.22.1', npm: '11.0.0', architecture: 'x64', browser: { actual: 'Chromium 100' }
  }))
  for (const item of attempts) {
    const artifact = path.join(directory, 'artifacts', 'temple-attempt-' + item.attempt)
    mkdirSync(artifact, { recursive: true })
    writeFileSync(path.join(artifact, 'measurement.json'), JSON.stringify(item))
  }
  return { directory, plan, attempts }
}
const row = (directory: string, evidence = ['private result.json']): ReleaseEvidence =>
  ({ row: 'linux/stable/lifecycle', status: 'reported', directory, evidence, inspection: 'private' })
const lifecycleRow = (plan: ReleasePlan, entry: ReleaseEvidence, load = (item: { directory: string }) => loadReport(item.directory)) =>
  releaseVerdict(plan, [entry], load).rows.find(item => item.id === 'linux/stable/lifecycle')!

test('the release matrix never accepts a soak run or a soak report as qualification', () => {
  const qualifying = reportDirectory(3)
  const soakRun = reportDirectory(5)
  const soakOutput = mkdtempSync(path.join(tmpdir(), 'soak-output-'))
  try {
    // Control: three clean attempts qualify, and a link to a soak report changes nothing.
    assert.equal(lifecycleRow(qualifying.plan, row(qualifying.directory)).status, 'passed')
    const referenced = lifecycleRow(qualifying.plan, row(qualifying.directory, ['private result.json', 'soak/temple-stable.json']))
    assert.equal(referenced.status, 'passed')
    assert.deepEqual(referenced.evidence, ['private result.json', 'soak/temple-stable.json'])

    // Five clean attempts in one run are soak evidence. The loader refuses them.
    assert.equal(soakReport([{ directory: soakRun.directory, report: JSON.parse(JSON.stringify({ lane: 'stable', wallet: soakRun.plan.pinnedWallet,
      lifecycleAttempts: soakRun.attempts, lifecycle: templeLifecycleReport(soakRun.attempts, { expected: 5, unexpected: 0, skipped: 0, flaky: 0 }, baseline.wallet.sha256, 5) })) }]).attempts.passRate, 1)
    assert.throws(() => loadReport(soakRun.directory), /Expected three lifecycle runner evidence directories/)
    const refused = lifecycleRow(soakRun.plan, row(soakRun.directory))
    assert.equal(refused.status, 'failed')
    assert.match(refused.reasons.join('; '), /Expected three lifecycle runner evidence directories/)

    // A loader that hands over all five attempts anyway is refused by the verdict itself.
    const forced = lifecycleRow(soakRun.plan, row(soakRun.directory), item => {
      const result = JSON.parse(JSON.stringify(soakRun.attempts))
      const loaded = loadReport(qualifying.directory)
      return { ...loaded, result: { ...loaded.result, stats: { expected: 5, unexpected: 0, skipped: 0, flaky: 0 }, lifecycleAttempts: result }, artifact: result, directory: item.directory }
    })
    assert.equal(forced.status, 'failed')
    assert.match(forced.reasons.join('; '), /Expected three \(3\) attempt measurement\(s\), observed 5/)
    assert.ok(forced.reasons.includes('Expected all attempts to pass with zero skips or retries'))

    // The soak report file itself is not a run report.
    writeFileSync(path.join(soakOutput, 'soak.json'), JSON.stringify(soakReport([{ directory: qualifying.directory, report: JSON.parse(JSON.stringify({
      lane: 'stable', wallet: qualifying.plan.pinnedWallet, lifecycleAttempts: qualifying.attempts,
      lifecycle: templeLifecycleReport(qualifying.attempts, { expected: 3, unexpected: 0, skipped: 0, flaky: 0 }, baseline.wallet.sha256) })) }])))
    assert.equal(lifecycleRow(qualifying.plan, row(soakOutput)).status, 'failed')
  } finally {
    for (const directory of [qualifying.directory, soakRun.directory, soakOutput]) rmSync(directory, { recursive: true, force: true })
  }
})
