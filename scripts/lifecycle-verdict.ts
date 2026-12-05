import { z } from 'zod'
import { classifyCapturedFindings, classifyLifecycleFindings, hasBlockingWalletFindings } from './ambient-findings.ts'

export const lifecycleSteps = [
  'onboarded public test account',
  'permission rejected; account remains absent',
  'permission recovery; exact independent identity',
  'authorized account survives reload',
  'signature verified; changed-payload negative control rejected',
  'signing rejected; account preserved',
  'disconnect clears account across reload'
] as const

const healthSide = z.object({
  status: z.enum(['clean', 'failed', 'degraded']),
  findings: z.array(z.unknown()), canceledRequests: z.array(z.unknown())
})
const measurement = z.object({
  attempt: z.number().int().min(0).max(2),
  workflow: z.literal('passed'),
  steps: z.array(z.string()).refine(value => JSON.stringify(value) === JSON.stringify(lifecycleSteps), 'Incomplete lifecycle steps'),
  signingTypeContract: z.object({ expected: z.literal('micheline'), observed: z.string().nullable() }),
  health: z.object({ scope: z.literal('post-onboarding'), dapp: healthSide, wallet: healthSide, unattributed: z.array(z.unknown()) })
})
const statistics = z.object({ expected: z.literal(3), unexpected: z.literal(0), skipped: z.literal(0), flaky: z.literal(0) })

export function lifecycleVerdict(values: unknown, stats: unknown, artifactSha256: unknown) {
  if (!statistics.safeParse(stats).success) throw new Error('Lifecycle statistics require three passes with zero skips or retries')
  const attempts = z.array(measurement).length(3, 'Expected three lifecycle measurements').parse(values)
  if (new Set(attempts.map(value => value.attempt)).size !== 3) throw new Error('Expected three distinct attempt IDs')
  for (const { health } of attempts) {
    for (const side of [health.dapp, health.wallet]) {
      if ((side.status === 'clean') !== (side.findings.length === 0)) throw new Error('Health status disagrees with findings')
    }
  }
  const contractFindings = [...attempts].sort((a, b) => a.attempt - b.attempt)
    .filter(value => value.signingTypeContract.observed !== value.signingTypeContract.expected)
    .map(value => ({ attempt: value.attempt, source: 'contract' as const, finding: value.signingTypeContract }))
  const findings = classifyLifecycleFindings('temple', [artifactSha256], attempts, contractFindings)
  const dappErrors = findings.dapp.length > 0
  const walletErrors = hasBlockingWalletFindings(findings)
  const unattributedErrors = attempts.some(value => value.health.unattributed.length > 0)
  const contractErrors = contractFindings.length > 0
  const status = dappErrors ? 'workflow-passed-with-dapp-errors'
    : walletErrors ? 'workflow-passed-with-wallet-findings'
    : unattributedErrors ? 'workflow-passed-with-unattributed-findings'
    : contractErrors ? 'workflow-passed-with-contract-findings'
    : !findings.baselineMatched ? 'workflow-passed-without-ambient-baseline'
    : 'workflow-passed'
  return { workflow: 'passed', status, attempts, findings }
}

export function templeLifecycleReport(values: unknown[], stats: unknown, artifactSha256: unknown) {
  try {
    return lifecycleVerdict(values, stats, artifactSha256)
  } catch (error) {
    return {
      workflow: 'failed' as const, status: 'diagnostic-failed' as const, attempts: values,
      evidenceError: String(error), findings: classifyCapturedFindings('temple', values, artifactSha256)
    }
  }
}
