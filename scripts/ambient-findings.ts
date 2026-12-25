import { z } from 'zod'
import baseline from '../fixtures/ambient-baseline.json' with { type: 'json' }
import { desktopWalletNames } from '../lib/desktop-wallets.ts'

const wallet = z.enum(['temple', 'kukai', ...desktopWalletNames])
type Wallet = z.infer<typeof wallet>
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const endpoint = z.string().refine(value => {
  const url = URL.parse(value)
  return url?.protocol === 'https:' && value === url.origin + url.pathname
}, 'Expected an exact HTTPS endpoint without credentials, query or fragment')
const rule = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('http'), endpoint, status: z.number().int().min(400).max(599) }),
  z.strictObject({ kind: z.literal('dns'), endpoint })
])
const baselineSchema = z.array(z.strictObject({
  wallet,
  artifactSha256: sha256,
  evidence: z.string().min(1),
  rules: z.array(rule)
})).refine(entries => new Set(entries.map(entry => entry.wallet + ':' + entry.artifactSha256)).size === entries.length,
  'Duplicate wallet artifact baseline')

export const parseAmbientBaseline = (input: unknown) => baselineSchema.parse(input)
const reviewed = parseAmbientBaseline(baseline)
type Rule = z.infer<typeof rule>
type Entry = { attempt: number; source: 'wallet' | 'dapp' | 'unattributed'; finding: unknown }
type ProtocolContract = { attempt: number; source: 'contract'; finding: { expected: string; observed: unknown } }
type Attempt = { attempt: number; health: {
  wallet: { findings: unknown[] }; dapp: { findings: unknown[] }; unattributed?: unknown[]
} | null }

const findingsSide = z.object({ findings: z.array(z.unknown()) })
const capturedAttempt = z.object({
  attempt: z.number().int().min(0),
  artifact: z.unknown().optional(),
  health: z.object({
    wallet: findingsSide, dapp: findingsSide, unattributed: z.array(z.unknown()).optional()
  }).nullish()
})

export function classifyCapturedFindings(name: Wallet, values: unknown, templeDigest?: unknown) {
  const attempts = (Array.isArray(values) ? values : []).flatMap(value => {
    const parsed = capturedAttempt.safeParse(value)
    return parsed.success ? [{ ...parsed.data, health: parsed.data.health ?? null }] : []
  })
  const artifacts = name === 'temple' ? [templeDigest]
    : name === 'kukai' ? attempts.map(value => recordOf(value.artifact).filesSha256)
    : attempts.map(value => recordOf(value.artifact).archiveSha256)
  return classifyLifecycleFindings(name, artifacts, attempts)
}

function recordOf(finding: unknown): Record<string, unknown> {
  return typeof finding === 'object' && finding !== null ? finding as Record<string, unknown> : {}
}

function request(finding: Record<string, unknown>): Rule | undefined {
  if (finding.method !== 'GET') return
  const endpoint = finding.endpoint ?? finding.url
  const status = finding.kind === 'http-error' ? Number(finding.detail) : finding.status
  const read = finding.kind === 'http' || finding.kind === 'http-error'
    ? { kind: 'http', endpoint, status }
    : (finding.kind === 'network' || finding.kind === 'request-failed') &&
      (finding.error ?? finding.detail) === 'net::ERR_NAME_NOT_RESOLVED' ? { kind: 'dns', endpoint } : undefined
  const parsed = rule.safeParse(read)
  return parsed.success ? parsed.data : undefined
}

function consoleRequest(finding: Record<string, unknown>, requests: readonly Rule[]): Rule | undefined {
  if (finding.kind !== 'console' && finding.kind !== 'console-error') return
  const message = finding.message ?? finding.detail
  const endpoint = finding.endpoint ?? finding.url
  return requests.find(rule => rule.endpoint === endpoint && (rule.kind === 'dns'
    ? message === 'Failed to load resource: net::ERR_NAME_NOT_RESOLVED'
    : message === `Failed to load resource: the server responded with a status of ${rule.status} ()`))
}

function isProtocol(finding: Record<string, unknown>) {
  const message = finding.message ?? finding.detail
  return typeof message === 'string' &&
    /No matching request found|Cannot read properties of undefined \(reading ['"]type['"]\)/i.test(message)
}

export function classifyLifecycleFindings(name: Wallet, artifacts: readonly unknown[], attempts: readonly Attempt[], contracts: readonly ProtocolContract[] = []) {
  const digest = sha256.safeParse(artifacts[0])
  const artifactSha256 = digest.success && artifacts.every(value => value === digest.data) ? digest.data : null
  const entries = reviewed.filter(entry => entry.wallet === name)
  const selected = entries.find(entry => entry.artifactSha256 === artifactSha256)
  const protocol: (Entry | ProtocolContract)[] = [...contracts]
  const dapp: Entry[] = []
  const walletRequestHandling: Entry[] = []
  const ambientService: (Entry & { baselined: boolean })[] = []
  for (const { attempt, health } of [...attempts].sort((a, b) => a.attempt - b.attempt)) {
    if (!health) continue
    const requests = health.wallet.findings.map(finding => request(recordOf(finding))).filter(rule => rule !== undefined)
    for (const finding of health.dapp.findings) dapp.push({ attempt, source: 'dapp', finding })
    for (const source of ['wallet', 'unattributed'] as const) {
      for (const finding of (source === 'wallet' ? health.wallet.findings : health.unattributed) ?? []) {
        const entry = { attempt, source, finding }
        const record = recordOf(finding)
        if (isProtocol(record)) {
          protocol.push(entry)
          continue
        }
        const read = source === 'wallet' ? request(record) ?? consoleRequest(record, requests) : undefined
        if (read) {
          const baselined = !!selected?.rules.some(rule => rule.endpoint === read.endpoint &&
            (rule.kind === 'dns' ? read.kind === 'dns' : read.kind === 'http' && rule.status === read.status))
          ambientService.push({ ...entry, baselined })
        } else walletRequestHandling.push(entry)
      }
    }
  }
  return { artifactSha256, baselineMatched: !!selected, protocol, dapp, walletRequestHandling, ambientService }
}

export function hasBlockingWalletFindings(findings: ReturnType<typeof classifyLifecycleFindings>) {
  return findings.protocol.some(entry => entry.source === 'wallet') ||
    findings.walletRequestHandling.some(entry => entry.source === 'wallet') ||
    findings.ambientService.some(entry => !entry.baselined)
}

const blockingLabels = {
  dapp: 'dApp findings',
  'wallet-protocol': 'Wallet protocol findings',
  'wallet-request-handling': 'Wallet request-handling findings',
  'ambient-service-unbaselined': 'Unbaselined ambient service findings',
  unattributed: 'Unattributed findings',
  contract: 'Contract findings',
  rpc: 'RPC findings'
} as const
export type BlockingClass = {
  class: keyof typeof blockingLabels | 'ambient-baseline-missing'
  count: number
  attempts: number[]
}

// Every class that keeps a verdict from a clean pass, with its count. The status names only the first.
export function blockingClasses(findings: ReturnType<typeof classifyLifecycleFindings>): BlockingClass[] {
  const from = (source: string) => [...findings.protocol, ...findings.walletRequestHandling].filter(entry => entry.source === source)
  const groups: [keyof typeof blockingLabels, readonly { attempt: number }[]][] = [
    ['dapp', findings.dapp],
    ['wallet-protocol', findings.protocol.filter(entry => entry.source === 'wallet')],
    ['wallet-request-handling', findings.walletRequestHandling.filter(entry => entry.source === 'wallet')],
    ['ambient-service-unbaselined', findings.ambientService.filter(entry => !entry.baselined)],
    ['unattributed', from('unattributed')],
    ['contract', from('contract')]
  ]
  const classes: BlockingClass[] = groups.filter(([, entries]) => entries.length).map(([name, entries]) => ({
    class: name,
    count: entries.length,
    attempts: [...new Set(entries.map(entry => entry.attempt))].sort((a, b) => a - b)
  }))
  if (!findings.baselineMatched) classes.push({ class: 'ambient-baseline-missing', count: 1, attempts: [] })
  return classes
}

export function describeBlockingClass(entry: BlockingClass) {
  if (entry.class === 'ambient-baseline-missing') return 'No reviewed ambient baseline matches the wallet artifact'
  return blockingLabels[entry.class] + ': ' + entry.count + ' in attempt' + (entry.attempts.length === 1 ? ' ' : 's ') + entry.attempts.join(', ')
}
