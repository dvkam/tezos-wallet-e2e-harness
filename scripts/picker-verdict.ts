import { z } from 'zod'

const side = z.object({ status: z.enum(['clean', 'failed', 'degraded']) })
const evidence = z.object({
  distribution: z.enum(['store-installed', 'release-archive-unpacked']),
  browserChannel: z.string(),
  browserVersion: z.string().optional(),
  extensionId: z.string().optional(),
  extensionVersion: z.string().optional(),
  storeProvenanceVerified: z.boolean().optional(),
  workflow: z.enum(['passed', 'failed']),
  signing: z.object({
    signatureVerified: z.boolean(), changedPayloadVerified: z.boolean(),
    response: z.object({ signingType: z.string().optional() }).passthrough()
  }).passthrough().optional(),
  health: z.object({ dapp: side, wallet: side, unattributed: z.array(z.unknown()) }).passthrough().nullable()
})

export function pickerVerdict(input: unknown) {
  const result = evidence.parse(input)
  if (result.workflow === 'failed') return { ...result, status: 'failed' }
  if (!result.browserVersion || !result.extensionVersion || !result.extensionId || !result.health ||
      !result.signing?.signatureVerified || result.signing.changedPayloadVerified) {
    throw new Error('Incomplete default picker signing evidence')
  }
  if (result.distribution === 'store-installed' &&
      (!result.storeProvenanceVerified || result.extensionId !== 'ookjlbkiijinhpmnjffcofjonbfbgaoc')) {
    throw new Error('Official Temple Store installation was not proven')
  }
  const status = result.health.dapp.status !== 'clean' ? 'workflow-passed-with-dapp-errors'
    : result.health.wallet.status !== 'clean' ? 'workflow-passed-with-wallet-findings'
    : result.health.unattributed.length ? 'workflow-passed-with-unattributed-findings'
    : result.signing.response.signingType !== 'micheline' ? 'workflow-passed-with-contract-findings'
    : 'workflow-passed'
  return { ...result, status }
}
