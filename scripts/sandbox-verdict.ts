import { z } from 'zod'
import { templeHealthStatus } from './health-status.ts'

const evidence = z.object({
  workflow: z.enum(['passed', 'failed']),
  transfer: z.enum(['passed', 'failed', 'not-run']),
  health: z.object({
    scope: z.literal('post-onboarding'),
    dapp: z.object({
      status: z.enum(['clean', 'failed']), findings: z.array(z.unknown()), canceledRequests: z.array(z.unknown())
    }),
    wallet: z.object({
      status: z.enum(['clean', 'degraded']), findings: z.array(z.unknown()), canceledRequests: z.array(z.unknown())
    }),
    unattributed: z.array(z.unknown())
  }).nullable()
})

export function sandboxVerdict(value: unknown, mode: 'network' | 'transfer', artifactSha256?: unknown) {
  const result = evidence.parse(value)
  if (result.health && [result.health.dapp, result.health.wallet].some(
    ({ status, findings }) => (status === 'clean') !== (findings.length === 0)
  )) throw new Error('Sandbox health status disagrees with its findings')
  if (result.workflow === 'passed' && (!result.health || result.transfer !== (mode === 'transfer' ? 'passed' : 'not-run'))) {
    throw new Error('Sandbox evidence does not prove the requested workflow')
  }
  // Network and transfer runs classify wallet findings as lifecycle runs do.
  const classified = templeHealthStatus(result.health ?? { dapp: { status: 'clean' }, wallet: { status: 'clean' } }, artifactSha256)
  return { ...result, ...classified, status: result.workflow === 'failed' ? 'failed' as const : classified.status }
}
