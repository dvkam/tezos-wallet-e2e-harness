import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeAttempts, type ClassifiedFindings, type FindingClass } from './failure-summary.ts'

// A soak report reads lifecycle runs of any attempt count and says how reliable the row is.
// It is diagnostic. Release qualification stays with exactly three clean attempts in one run.
export const soakNote = 'Diagnostic evidence only. A soak report never qualifies a release row.'

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown) => typeof value === 'string' ? value : undefined
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const rate = (part: number, total: number) => total === 0 ? 0 : Math.round(part / total * 10_000) / 10_000

// Nearest rank on the observed values. No value is interpolated.
export function percentiles(values: readonly number[]) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const at = (percent: number) => sorted[Math.max(0, Math.ceil(percent / 100 * sorted.length) - 1)]!
  return { samples: sorted.length, min: sorted[0]!, p50: at(50), p90: at(90), p95: at(95), max: sorted.at(-1)! }
}

// Playwright counts every attempt it ran. A measurement can be missing, when the attempt hit its
// time limit, or say passed, when the attempt failed after its last step. Both are failures.
function countAttempts(report: Record<string, unknown>, measured: { total: number; passed: number }) {
  const stats = record(report.stats)
  const [expected, unexpected, flaky] = [stats.expected, stats.unexpected, stats.flaky].map(number)
  if (expected === undefined || unexpected === undefined) return { ...measured, failed: measured.total - measured.passed, measured: measured.total, disputed: 0, counted: null }
  const counted = expected + unexpected + (flaky ?? 0)
  const total = Math.max(measured.total, counted)
  const passed = Math.min(measured.passed, expected)
  // Playwright failed an attempt whose measurement says it passed, for example in its cleanup.
  return { total, passed, failed: total - passed, measured: measured.total, disputed: measured.passed - passed, counted }
}

export type SoakInput = { directory: string; report: unknown }

export function soakReport(inputs: readonly SoakInput[]) {
  if (inputs.length === 0) throw new Error('A soak report needs at least one lifecycle run')
  const runs = inputs.map(({ directory, report: raw }) => {
    const report = record(raw)
    const attempts = report.lifecycleAttempts ?? report.attempts
    const lifecycle = record(report.lifecycle)
    if (!Array.isArray(attempts) || !lifecycle.findings) throw new Error('Not a lifecycle run report: ' + directory)
    const wallet = string(report.wallet) ?? 'temple'
    const artifact = string(record(report.wallet).sha256) ?? string(record(report.artifact).archiveSha256) ??
      string(record(report.artifact).filesSha256) ?? string(record(lifecycle.findings).artifactSha256) ?? null
    const summary = summarizeAttempts(wallet, attempts, lifecycle.findings as ClassifiedFindings)
    return {
      directory: path.basename(directory), location: path.resolve(directory), report, wallet, artifact, attempts: attempts.map(record), summary,
      count: countAttempts(report, summary.attempts)
    }
  })
  const [first] = runs
  for (const [index, run] of runs.entries()) {
    if (run.wallet !== first!.wallet || run.report.lane !== first!.report.lane || run.report.distribution !== first!.report.distribution) {
      throw new Error('A soak report covers one wallet, distribution and lane. ' + run.directory + ' differs from ' + first!.directory)
    }
    const same = runs.slice(0, index).find(other => other.location === run.location ||
      (other.report.runId !== undefined && other.report.runId === run.report.runId))
    if (same) throw new Error('The same run is given twice: ' + same.directory + ' and ' + run.directory)
  }
  const total = runs.reduce((sum, run) => sum + run.count.total, 0)
  const passed = runs.reduce((sum, run) => sum + run.count.passed, 0)
  // Findings come from measurements, so their rates only cover attempts that left one.
  const measured = runs.reduce((sum, run) => sum + run.count.measured, 0)

  const steps = new Map<string, { passed: number; failed: number; untimed: number; passedMs: number[]; failedMs: number[] }>()
  const attemptDurations: number[] = []
  for (const run of runs) for (const attempt of run.attempts) {
    const results = Array.isArray(attempt.stepResults) ? attempt.stepResults.map(record) : []
    let sum = 0
    let complete = results.length > 0
    for (const result of results) {
      const step = string(result.step)
      if (!step || result.status === 'skipped') continue
      const entry = steps.get(step) ?? { passed: 0, failed: 0, untimed: 0, passedMs: [], failedMs: [] }
      steps.set(step, entry)
      entry[result.status === 'passed' ? 'passed' : 'failed']++
      const duration = number(result.durationMs)
      if (duration === undefined) {
        // Measurements written before step timing still count toward the pass rate.
        entry.untimed++
        complete = false
      } else {
        entry[result.status === 'passed' ? 'passedMs' : 'failedMs'].push(duration)
        sum += duration
      }
    }
    if (attempt.workflow === 'passed' && complete) attemptDurations.push(sum)
  }

  const failures = new Map<string, { fingerprint: string; step: string | null; error: string; detail: string[]; count: number; runs: number }>()
  const findings = new Map<string, {
    fingerprint: string; class: FindingClass; blocking: boolean; endpoint: string | null; status: string
    kinds: Record<string, number>; records: number; attempts: Set<string>; runs: number
  }>()
  for (const [index, run] of runs.entries()) {
    for (const group of run.summary.failures) {
      const entry = failures.get(group.fingerprint) ?? { fingerprint: group.fingerprint, step: group.step, error: group.error, detail: group.detail, count: 0, runs: 0 }
      entry.count += group.count
      entry.runs++
      failures.set(group.fingerprint, entry)
    }
    for (const group of run.summary.findings) {
      const entry = findings.get(group.fingerprint) ?? {
        fingerprint: group.fingerprint, class: group.class, blocking: group.blocking, endpoint: group.endpoint, status: group.status,
        kinds: {}, records: 0, attempts: new Set<string>(), runs: 0
      }
      // A later run can carry a reviewed baseline the earlier one lacked. Blocking in any run stays blocking.
      if (group.blocking && !entry.blocking) Object.assign(entry, { class: group.class, blocking: true })
      for (const [kind, count] of Object.entries(group.kinds)) entry.kinds[kind] = (entry.kinds[kind] ?? 0) + count
      entry.records += group.count
      entry.runs++
      for (const attempt of group.attempts) entry.attempts.add(index + ':' + attempt)
      findings.set(group.fingerprint, entry)
    }
  }
  const findingGroups = [...findings.values()].map(({ attempts, ...group }) => ({
    ...group, attemptsAffected: attempts.size, attemptRate: rate(attempts.size, measured),
    presence: attempts.size === measured ? 'every-attempt' as const : 'intermittent' as const
  })).sort((a, b) => b.attemptsAffected - a.attemptsAffected || (a.endpoint ?? '').localeCompare(b.endpoint ?? '') || a.status.localeCompare(b.status))

  // Ambient drift: which background service failures are constant and which come and go.
  const origins = new Map<string, { origin: string; statuses: Record<string, number>; endpoints: Set<string>; attempts: Set<string>; baselined: Set<boolean> }>()
  for (const group of findings.values()) {
    if (!group.class.startsWith('ambient-service') || group.endpoint === null) continue
    const origin = URL.parse(group.endpoint)?.origin ?? group.endpoint
    const entry = origins.get(origin) ?? { origin, statuses: {}, endpoints: new Set<string>(), attempts: new Set<string>(), baselined: new Set<boolean>() }
    entry.statuses[group.status] = (entry.statuses[group.status] ?? 0) + group.records
    entry.endpoints.add(group.endpoint)
    entry.baselined.add(!group.blocking)
    for (const attempt of group.attempts) entry.attempts.add(attempt)
    origins.set(origin, entry)
  }
  const ambient = findingGroups.filter(group => group.class.startsWith('ambient-service'))

  return {
    kind: 'soak' as const,
    schemaVersion: 1 as const,
    qualifies: false as const,
    note: soakNote,
    wallet: first!.wallet,
    lane: string(first!.report.lane) ?? null,
    runs: runs.map(run => ({
      directory: run.directory,
      runId: string(run.report.runId) ?? null,
      status: string(run.report.status) ?? null,
      harnessCommit: string(run.report.harnessCommit) ?? null,
      sourceSha256: string(run.report.sourceSha256) ?? null,
      dirtySource: run.report.dirtySource === true,
      walletArtifact: run.artifact,
      startedAt: string(run.report.startedAt) ?? null,
      durationMs: number(run.report.durationMs) ?? null,
      attempts: run.count
    })),
    sameSource: new Set(runs.map(run => run.report.sourceSha256)).size === 1 && new Set(runs.map(run => run.artifact)).size === 1,
    attempts: { total, passed, failed: total - passed, passRate: rate(passed, total), measured },
    attemptDurationMs: percentiles(attemptDurations),
    steps: [...steps].map(([step, entry]) => ({
      step,
      passed: entry.passed,
      failed: entry.failed,
      untimed: entry.untimed,
      durationMs: percentiles(entry.passedMs),
      failedDurationMs: percentiles(entry.failedMs)
    })),
    failures: [...failures.values()].map(group => ({ ...group, attemptRate: rate(group.count, total) }))
      .sort((a, b) => b.count - a.count || a.error.localeCompare(b.error)),
    findings: findingGroups,
    ambientDrift: {
      everyAttempt: ambient.filter(group => group.presence === 'every-attempt').map(group => group.fingerprint),
      intermittent: ambient.filter(group => group.presence === 'intermittent').map(group => group.fingerprint),
      unbaselined: ambient.filter(group => group.blocking).length,
      baselined: ambient.filter(group => !group.blocking).length,
      origins: [...origins.values()].map(entry => ({
        origin: entry.origin,
        statuses: Object.fromEntries(Object.entries(entry.statuses).sort()),
        endpoints: entry.endpoints.size,
        attemptsAffected: entry.attempts.size,
        attemptRate: rate(entry.attempts.size, measured),
        rateLimited: Object.hasOwn(entry.statuses, '429'),
        baselined: entry.baselined.size === 2 ? 'some' as const : entry.baselined.has(true) ? 'all' as const : 'none' as const
      })).sort((a, b) => b.attemptsAffected - a.attemptsAffected || a.origin.localeCompare(b.origin))
    }
  }
}
export type SoakReport = ReturnType<typeof soakReport>

const seconds = (milliseconds: number) => (milliseconds / 1000).toFixed(1) + ' s'

export function describeSoak(soak: SoakReport) {
  const { attempts } = soak
  return [
    'Soak, ' + soak.wallet + ' ' + (soak.lane ?? 'unknown lane') + ': ' + attempts.passed + ' of ' + attempts.total + ' attempts passed (' +
      (attempts.passRate * 100).toFixed(1) + '%) in ' + soak.runs.length + ' run' + (soak.runs.length === 1 ? '' : 's') +
      (soak.sameSource ? '' : ', sources or wallet artifacts differ between runs'),
    soakNote,
    ...soak.runs.map(run => 'Run ' + run.directory + ': ' + run.attempts.passed + ' of ' + run.attempts.total + ' passed, status ' + (run.status ?? 'unknown') +
      (run.attempts.counted === null ? ', no Playwright counts' : '') +
      (run.attempts.measured < run.attempts.total ? ', ' + (run.attempts.total - run.attempts.measured) + ' failed without a measurement' : '') +
      (run.attempts.disputed ? ', ' + run.attempts.disputed + ' failed in Playwright although the measurement says passed' : '')),
    ...(soak.attemptDurationMs ? ['Passed attempt, steps only: p50 ' + seconds(soak.attemptDurationMs.p50) + ', p95 ' + seconds(soak.attemptDurationMs.p95) +
      ', max ' + seconds(soak.attemptDurationMs.max)] : []),
    ...soak.steps.map(step => 'Step "' + step.step + '": ' + step.passed + ' passed, ' + step.failed + ' failed' +
      (step.untimed ? ', ' + step.untimed + ' without timing' : '') +
      (step.durationMs ? ', p50 ' + seconds(step.durationMs.p50) + ', p95 ' + seconds(step.durationMs.p95) + ', max ' + seconds(step.durationMs.max) : '') +
      (step.failedDurationMs ? ', failed after p50 ' + seconds(step.failedDurationMs.p50) : '')),
    ...soak.failures.map(group => 'Failure ' + group.fingerprint + ': ' + group.count + ' of ' + attempts.total + ' attempts' +
      (group.step === null ? '' : ' at "' + group.step + '"') + ': ' + [group.error, ...group.detail].join(' | ')),
    ...soak.ambientDrift.origins.map(origin => 'Ambient ' + origin.origin + ': ' + origin.attemptsAffected + ' of ' + attempts.measured + ' attempts, ' +
      origin.endpoints + ' endpoint' + (origin.endpoints === 1 ? '' : 's') + ', status ' +
      Object.entries(origin.statuses).map(([status, count]) => status + ' x' + count).join(', ') + ', baselined: ' + origin.baselined),
    ...soak.findings.filter(group => group.blocking && !group.class.startsWith('ambient-service')).map(group =>
      'Finding ' + group.fingerprint + ': ' + group.class + ' ' + [group.endpoint, group.status].filter(part => part !== null).join(' ') +
      ' in ' + group.attemptsAffected + ' of ' + attempts.measured + ' attempts')
  ]
}

function isMainModule() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}
if (isMainModule()) {
  try {
    const args = process.argv.slice(2)
    const flag = args.indexOf('--out')
    const out = flag < 0 ? undefined : args[flag + 1]
    const directories = flag < 0 ? args : [...args.slice(0, flag), ...args.slice(flag + 2)]
    if (directories.length === 0 || (flag >= 0 && !out) || directories.some(name => name.startsWith('--'))) {
      throw new Error('Use: node scripts/soak-report.ts <lifecycle report directory>... [--out soak.json]')
    }
    const soak = soakReport(directories.map(directory => ({
      directory: realpathSync(directory), report: JSON.parse(readFileSync(path.join(directory, 'result.json'), 'utf8'))
    })))
    if (out) {
      // Never replace a file: a wrong path could point at the evidence of a run.
      writeFileSync(out, JSON.stringify(soak, null, 2) + '\n', { flag: 'wx' })
      console.log(describeSoak(soak).join('\n'))
    } else {
      console.log(JSON.stringify(soak, null, 2))
    }
  } catch (error) {
    console.error(String(error))
    process.exitCode = 2
  }
}
