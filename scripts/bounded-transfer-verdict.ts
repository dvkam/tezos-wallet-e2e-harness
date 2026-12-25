import { z } from 'zod'
import { templeHealthStatus } from './health-status.ts'

const side = z.object({ status: z.enum(['clean', 'failed', 'degraded']), findings: z.array(z.unknown()).optional() }).passthrough()
const health = z.object({ dapp: side, wallet: side, unattributed: z.array(z.unknown()) }).passthrough()

export function boundedTransferVerdict(input: unknown, artifactSha256?: unknown) {
  const result = z.object({
    mode: z.enum(['live', 'tezbox-control']), workflow: z.enum(['passed', 'failed']),
    transfer: z.enum(['not-attempted', 'uncertain', 'applied']), rpc: z.enum(['not-verified', 'verified']),
    confirmation: z.object({ hash: z.string(), block: z.string(), predecessor: z.string() }).passthrough().optional(),
    health: health.nullable()
  }).passthrough().parse(input)
  if (result.workflow === 'failed') return { ...result, status: 'failed' as const }
  if (result.transfer !== 'applied' || result.rpc !== 'verified' || !result.confirmation || !result.health) {
    throw new Error('Bounded transfer success lacks required receipt, RPC, or health evidence')
  }
  // A transfer classifies wallet findings as lifecycle runs do.
  return { ...result, ...templeHealthStatus(result.health, artifactSha256) }
}
