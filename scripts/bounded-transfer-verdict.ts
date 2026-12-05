import { z } from 'zod'

const health = z.object({
  dapp: z.object({ status: z.enum(['clean', 'failed', 'degraded']) }).passthrough(),
  wallet: z.object({ status: z.enum(['clean', 'failed', 'degraded']) }).passthrough(),
  unattributed: z.array(z.unknown())
}).passthrough()

export function boundedTransferVerdict(input: unknown) {
  const result = z.object({
    mode: z.enum(['live', 'tezbox-control']), workflow: z.enum(['passed', 'failed']),
    transfer: z.enum(['not-attempted', 'uncertain', 'applied']), rpc: z.enum(['not-verified', 'verified']),
    confirmation: z.object({ hash: z.string(), block: z.string(), predecessor: z.string() }).passthrough().optional(),
    health: health.nullable()
  }).passthrough().parse(input)
  if (result.workflow === 'failed') return { ...result, status: 'failed' }
  if (result.transfer !== 'applied' || result.rpc !== 'verified' || !result.confirmation || !result.health) {
    throw new Error('Bounded transfer success lacks required receipt, RPC, or health evidence')
  }
  const status = result.health.dapp.status !== 'clean' ? 'workflow-passed-with-dapp-errors'
    : result.health.wallet.status !== 'clean' ? 'workflow-passed-with-wallet-findings'
    : result.health.unattributed.length ? 'workflow-passed-with-unattributed-findings'
    : 'workflow-passed'
  return { ...result, status }
}
