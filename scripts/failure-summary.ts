import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// A readable summary derived from raw attempts and classified findings. It never replaces them.
// A fingerprint names one failure or finding, whichever attempt or run it appears in.

type Entry = { attempt: number; source: string; finding: unknown; baselined?: boolean }
export type ClassifiedFindings = {
  protocol: readonly Entry[]
  dapp: readonly Entry[]
  walletRequestHandling: readonly Entry[]
  ambientService: readonly Entry[]
}

const classes = ['dapp', 'wallet-protocol', 'wallet-request-handling', 'ambient-service-unbaselined', 'unattributed', 'contract',
  'ambient-service-baselined'] as const
export type FindingClass = (typeof classes)[number]

export type FailureGroup = {
  fingerprint: string
  step: string | null
  error: string
  detail: string[]
  count: number
  attempts: number[]
}
// One endpoint and outcome. Chromium repeats a failed request as a console error: kinds counts both.
export type FindingGroup = {
  fingerprint: string
  class: FindingClass
  blocking: boolean
  endpoint: string | null
  status: string
  kinds: Record<string, number>
  count: number
  attempts: number[]
}
export type RunSummary = {
  schemaVersion: 1
  wallet: string
  attempts: { total: number; passed: number; failed: number }
  failures: FailureGroup[]
  findings: FindingGroup[]
  fingerprints: string[]
}

export const fingerprint = (parts: readonly (string | number | null)[]) =>
  'fp1-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)

// Values that differ between attempts of the same failure.
function scrub(text: string) {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/chrome-extension:\/\/[a-p]{32}/g, 'chrome-extension://<extension>')
    .replace(/\b(?:tz[1-4]|KT1)[1-9A-HJ-NP-Za-km-z]{33}\b/g, '<address>')
    .replace(/\bo[1-9A-HJ-NP-Za-km-z]{50}\b/g, '<operation>')
    .replace(/\b(?:edsig|spsig|p2sig|sig)[1-9A-HJ-NP-Za-km-z]{80,}\b/g, '<signature>')
    .replace(/\b(?:edpk|sppk|p2pk)[1-9A-HJ-NP-Za-km-z]{50}\b/g, '<public key>')
    .replace(/\b(?:0x)?[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/(127\.0\.0\.1|localhost):\d+/g, '$1:<port>')
    // An HTTP status says what went wrong. Other numbers are counts, times and ports.
    .replace(/(\b(?:status(?: code)?|HTTP)[ :=]{1,2}[1-5]\d\d\b)|(?<![A-Za-z_<])\d+(?:\.\d+)?/gi, (_, status?: string) => status ?? '<n>')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeError(text: string) {
  const lines = text.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map(line => line.trimEnd())
  const first = lines.findIndex(line => line.trim() !== '')
  const head = first < 0 ? '' : scrub(lines[first]!)
  const detail: string[] = []
  // The element the call was about. Without it, two buttons of one step look like one failure.
  // An assertion names it itself. An action only names it in its call log.
  const locator = lines.map(line => /^\s*Locator: +(\S.*)$/.exec(line)?.[1]).find(Boolean) ??
    lines.map(line => /^\s*- waiting for (\S.*)$/.exec(line)?.[1]).find(Boolean)
  if (locator) detail.push('Locator: ' + scrub(locator))
  const limit = detail.length + 6
  for (const line of first < 0 ? [] : lines.slice(first + 1)) {
    if (/^\s*call log:/i.test(line)) break
    // Changed lines of an assertion diff, or its expected and received values.
    // The two count headers of a diff say nothing about the failure.
    const changed = /^([-+]) {2,}(\S.*)$/.exec(line)
    const value = /^(Expected|Received)(?: \w+)?: +(\S.*)$/.exec(line)
    if (detail.length >= limit) continue
    if (changed) detail.push(changed[1] + ' ' + scrub(changed[2]!))
    // A short number that is the whole value, such as an HTTP status, is the failure itself.
    else if (value) detail.push(value[1] + ': ' + (/^-?\d{1,4}$/.test(value[2]!) ? value[2]! : scrub(value[2]!)))
  }
  return { head, detail }
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
const text = (value: unknown) => typeof value === 'string' ? value : value === undefined ? undefined : JSON.stringify(value)
const sorted = (values: Iterable<number>) => [...new Set(values)].sort((a, b) => a - b)

function findingClass(group: keyof ClassifiedFindings, entry: Entry): FindingClass {
  if (group === 'dapp') return 'dapp'
  if (group === 'ambientService') return entry.baselined ? 'ambient-service-baselined' : 'ambient-service-unbaselined'
  if (entry.source === 'contract') return 'contract'
  if (entry.source === 'unattributed') return 'unattributed'
  return group === 'protocol' ? 'wallet-protocol' : 'wallet-request-handling'
}

function findingStatus(kind: string, finding: Record<string, unknown>) {
  if (kind === 'contract') return 'expected ' + text(finding.expected) + ', observed ' + text(finding.observed ?? null)
  const detail = text(finding.detail ?? finding.message ?? finding.error ?? finding.status) ?? ''
  if (kind === 'http-error' || kind === 'http' || kind === 'request-failed' || kind === 'network') return detail
  const resource = /^Failed to load resource: (?:the server responded with a status of (\d+)|(net::\S+))/.exec(detail)
  return resource ? (resource[1] ?? resource[2])! : scrub(detail).slice(0, 200)
}

// What went wrong outside the recorded steps. It is part of the failure, so a failed cleanup or
// evidence scan is never listed as the known failure of a step.
function outsideSteps(value: Record<string, unknown>) {
  const cleanup = Array.isArray(value.cleanupErrors) ? value.cleanupErrors.map(error => 'cleanup: ' + normalizeError(text(error) ?? '').head) : []
  const scan = record(value.secretScan).status
  return [...cleanup, ...(scan === undefined || scan === 'passed' ? [] : ['evidence scan: ' + text(scan)])]
}

export function summarizeAttempts(wallet: string, values: readonly unknown[], findings: ClassifiedFindings): RunSummary {
  const attempts = values.map(record)
  const failures = new Map<string, FailureGroup>()
  let passed = 0
  for (const [index, value] of attempts.entries()) {
    const outside = outsideSteps(value)
    // The workflow is marked as passed before the last screenshot and the cleanup.
    if (value.workflow === 'passed' && value.error === undefined && outside.length === 0) {
      passed++
      continue
    }
    const id = typeof value.attempt === 'number' ? value.attempt : index
    const results = Array.isArray(value.stepResults) ? value.stepResults.map(record) : []
    const failed = results.find(result => result.status === 'failed')
    const step = typeof failed?.step === 'string' ? failed.step : null
    const raw = text(failed?.error) ?? text(value.error)
    const { head, detail: described } = raw ? normalizeError(raw) : { head: 'No failed step recorded', detail: [] }
    // With no failed step, the wallet adapters still say how far the attempt got.
    const position = failed ? [] : (['stage', 'action', 'phase'] as const)
      .flatMap(name => typeof value[name] === 'string' ? [name + ': ' + scrub(value[name])] : [])
    const detail = [...described, ...position, ...outside]
    const key = fingerprint(['failure', wallet, step, head, ...detail])
    const group = failures.get(key) ?? { fingerprint: key, step, error: head, detail, count: 0, attempts: [] }
    group.count++
    group.attempts = sorted([...group.attempts, id])
    failures.set(key, group)
  }

  const groups = new Map<string, FindingGroup>()
  for (const name of ['dapp', 'protocol', 'walletRequestHandling', 'ambientService'] as const) {
    for (const entry of findings[name]) {
      const finding = record(entry.finding)
      const kind = entry.source === 'contract' ? 'contract' : text(finding.kind) ?? 'unknown'
      // An unpacked extension gets its ID from its path. The ID is not part of what failed.
      const endpoint = text(finding.endpoint ?? finding.url)?.replace(/^chrome-extension:\/\/[a-p]{32}/, 'chrome-extension://<extension>') ?? null
      const status = findingStatus(kind, finding)
      const group = findingClass(name, entry)
      // A reviewed baseline changes the class, not the identity of the finding.
      const key = fingerprint(['finding', wallet, group.replace(/-(un)?baselined$/, ''), endpoint, status])
      const existing = groups.get(key) ?? {
        fingerprint: key, class: group, blocking: group !== 'ambient-service-baselined', endpoint, status, kinds: {}, count: 0, attempts: []
      }
      existing.kinds[kind] = (existing.kinds[kind] ?? 0) + 1
      existing.count++
      existing.attempts = sorted([...existing.attempts, entry.attempt])
      groups.set(key, existing)
    }
  }

  const failureGroups = [...failures.values()].sort((a, b) =>
    b.count - a.count || (a.step ?? '').localeCompare(b.step ?? '') || a.error.localeCompare(b.error))
  const findingGroups = [...groups.values()].sort((a, b) =>
    classes.indexOf(a.class) - classes.indexOf(b.class) || b.count - a.count ||
    (a.endpoint ?? '').localeCompare(b.endpoint ?? '') || a.status.localeCompare(b.status))
  return {
    schemaVersion: 1,
    wallet,
    attempts: { total: attempts.length, passed, failed: attempts.length - passed },
    failures: failureGroups,
    findings: findingGroups,
    fingerprints: [...failureGroups, ...findingGroups].map(group => group.fingerprint).sort()
  }
}

const inAttempts = (attempts: readonly number[]) => 'in attempt' + (attempts.length === 1 ? ' ' : 's ') + attempts.join(', ')
const shorten = (endpoint: string) => endpoint.length <= 120 ? endpoint : endpoint.slice(0, 80) + '…' + endpoint.slice(-36)

// One line per group for the terminal and the log. The report keeps every group in full.
export function describeSummary(summary: RunSummary, limit = 20) {
  const findings = summary.findings.map(group => 'Finding ' + group.fingerprint + ': ' + group.class + ' ' +
    [group.endpoint === null ? null : shorten(group.endpoint), group.status].filter(part => part !== null).join(' ') + ' (' +
    Object.entries(group.kinds).sort().map(([kind, count]) => kind + ' ' + count).join(', ') + ') ' + inAttempts(group.attempts))
  return [
    'Attempts: ' + summary.attempts.passed + ' of ' + summary.attempts.total + ' passed',
    ...summary.failures.map(group => 'Failure ' + group.fingerprint + ': ' + group.count +
      (group.step === null ? ' with no failed step ' : ' at "' + group.step + '" ') + inAttempts(group.attempts) + ': ' +
      [group.error, ...group.detail].join(' | ')),
    ...findings.slice(0, limit),
    ...(findings.length > limit ? [(findings.length - limit) + ' more finding groups are in the report summary'] : [])
  ]
}

// Summarize a saved report again: node scripts/failure-summary.ts reports/<run> [--json]
export function summarizeReport(directory: string) {
  const report = JSON.parse(readFileSync(path.join(directory, 'result.json'), 'utf8'))
  const attempts: unknown = report.lifecycleAttempts ?? report.attempts
  const findings: ClassifiedFindings | undefined = report.lifecycle?.findings
  if (!Array.isArray(attempts) || !findings) throw new Error('The report has no lifecycle attempts and classified findings')
  return summarizeAttempts(typeof report.wallet === 'string' ? report.wallet : 'temple', attempts, findings)
}

function isMainModule() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}
if (isMainModule()) {
  const [directory, flag] = process.argv.slice(2)
  try {
    if (!directory || (flag !== undefined && flag !== '--json')) throw new Error('Use: node scripts/failure-summary.ts <report directory> [--json]')
    const summary = summarizeReport(directory)
    console.log(flag ? JSON.stringify(summary, null, 2) : describeSummary(summary, Infinity).join('\n'))
  } catch (error) {
    console.error(String(error))
    process.exitCode = 2
  }
}
