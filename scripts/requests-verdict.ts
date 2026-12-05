import { z } from 'zod'

const healthSide = z.object({
  status: z.enum(['clean', 'failed', 'degraded']), findings: z.array(z.unknown()), canceledRequests: z.array(z.unknown())
})
const observation = z.object({
  request: z.enum(['sign-raw', 'sign-operation', 'operation-rejected']),
  status: z.enum(['passed', 'rejected', 'not-reached']),
  error: z.object({ name: z.string(), code: z.string().optional() }).optional(),
  signatureVerified: z.boolean().optional(),
  templeRewrapVerified: z.boolean().optional(),
  broadcastHash: z.string().optional()
})
const evidence = z.object({
  workflow: z.enum(['passed', 'failed']),
  observations: z.array(observation),
  health: z.object({ scope: z.literal('post-onboarding'), dapp: healthSide, wallet: healthSide, unattributed: z.array(z.unknown()) }).nullable()
})

export function requestsVerdict(value: unknown) {
  const result = evidence.parse(value)
  // The fixture account must never submit anything. A hash means the wallet broadcast the request.
  if (result.observations.some(entry => entry.broadcastHash !== undefined)) throw new Error('The operation request was broadcast')
  if (result.health && [result.health.dapp, result.health.wallet].some(side => (side.status === 'clean') !== (side.findings.length === 0))) {
    throw new Error('Request health status disagrees with its findings')
  }
  if (result.workflow === 'failed') return { ...result, status: 'failed' as const }
  const [raw, operation, rejected] = result.observations
  if (result.observations.length !== 3 || !result.health ||
      raw?.request !== 'sign-raw' || raw.status !== 'passed' || raw.signatureVerified === undefined ||
      operation?.request !== 'sign-operation' || operation.status !== 'passed' || operation.signatureVerified === undefined ||
      rejected?.request !== 'operation-rejected' || rejected.status !== 'rejected' || rejected.error?.code !== 'ABORTED_ERROR') {
    throw new Error('Request evidence does not contain every request with its expected outcome')
  }
  const status = result.health.dapp.status !== 'clean' ? 'workflow-passed-with-dapp-errors'
    : result.health.wallet.status !== 'clean' ? 'workflow-passed-with-wallet-findings'
    : result.health.unattributed.length ? 'workflow-passed-with-unattributed-findings'
    : !raw.signatureVerified || !operation.signatureVerified ? 'workflow-passed-with-contract-findings'
    : 'workflow-passed'
  return { ...result, status }
}
