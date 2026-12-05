import { z } from 'zod'
import fixture from '../fixtures/account.json' with { type: 'json' }
import {
  evaluateWalletVerdict,
  michelineSigningTypeCheck,
  stepResultSchema,
  type WalletVerdictSpec
} from './verdict-core.ts'

export const umamiSteps = Object.freeze([
  'onboarded public test account',
  'permission rejected; account remains absent',
  'permission recovery; exact independent identity',
  'authorized account survives reload',
  'signature verified; changed-payload negative control rejected',
  'disconnect clears account across reload',
  'permission recovery after disconnect; exact independent identity',
  'signing rejected; wallet revokes connection as declared',
  'permission recovery after signing rejection; exact independent identity and signature'
])

const identity = z.object({ address: z.string(), publicKey: z.string(), network: z.literal('mainnet') })
const side = z.object({
  status: z.enum(['clean', 'failed', 'degraded']),
  findings: z.array(z.unknown()),
  canceledRequests: z.array(z.unknown())
})

export const umamiArtifactSchema = z.object({
  name: z.literal('Umami'),
  version: z.literal('2.3.8'),
  sourceCommit: z.literal('771e1d34ac714899a0056079f5d0e764bce427ef'),
  archiveSha256: z.literal('98c67e59a5f716cef4ea24b5039143fd72ad038dfc21028233210f5252fa5a5f'),
  extractedFileCount: z.number().int().positive(),
  extractedTreeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  extractedFilesMatchArchive: z.literal(true),
  executableSha256: z.string().regex(/^[a-f0-9]{64}$/)
})

export const umamiMeasurementSchema = z.looseObject({
  attempt: z.number().int().min(0),
  wallet: z.literal('umami'),
  picker: z.literal('p2p'),
  workflow: z.enum(['passed', 'failed']),
  stage: z.string(),
  steps: z.array(z.string()).optional(),
  stepResults: z.array(stepResultSchema).optional(),
  artifact: umamiArtifactSchema.optional(),
  walletRuntimeVersion: z.string().optional(),
  consumerBrowserVersion: z.string().optional(),
  account: identity.optional(),
  beaconRequests: z.array(z.object({
    operation: z.enum(['permission', 'sign']),
    status: z.enum(['passed', 'rejected']),
    requestId: z.string().min(1),
    responseId: z.string().min(1)
  })).optional(),
  signedRequests: z.array(z.object({
    id: z.string().min(1),
    signature: z.string(),
    requestedPayload: z.string(),
    signingType: z.unknown()
  })),
  signingTypeContract: z.object({ expected: z.literal('micheline'), observed: z.unknown() }).optional(),
  disconnectContract: z.object({ status: z.literal('passed'), accountAfterReload: z.null() }).optional(),
  signingRejectionContract: z.object({ status: z.literal('passed'), observedAccount: z.null(), code: z.literal('ABORTED_ERROR') }).optional(),
  recoveryAfterSigningRejection: z.object({ status: z.literal('passed'), account: identity, secondSignatureVerified: z.literal(true) }).optional(),
  secretScan: z.object({ status: z.enum(['passed', 'failed', 'not-run']) }).optional(),
  health: z.object({
    scope: z.enum(['after-CDP-attachment-including-onboarding', 'wallet-startup-and-post-onboarding']),
    dapp: side,
    wallet: side,
    unattributed: z.array(z.unknown()).optional()
  }).nullable()
})

type UmamiAttempt = z.infer<typeof umamiMeasurementSchema>

const expectedBeaconOrder = [
  'permission:rejected',
  'permission:passed',
  'sign:passed',
  'permission:passed',
  'sign:rejected',
  'permission:passed',
  'sign:passed'
] as const

export const umamiVerdictSpec: WalletVerdictSpec<UmamiAttempt> = {
  wallet: 'umami',
  steps: umamiSteps,
  healthScopes: ['after-CDP-attachment-including-onboarding', 'wallet-startup-and-post-onboarding'],
  signatureSource: 'signedRequests',
  requiredSignatures: 2,
  requireDistinctSignatureIds: true,
  attemptSchema: umamiMeasurementSchema,
  artifactDigests: attempts => attempts.map(item => item.artifact?.archiveSha256),
  contractChecks: [michelineSigningTypeCheck<UmamiAttempt>({ signatureSource: 'signedRequests', requireSummary: true })],
  extraChecks(attempt) {
    const reasons: string[] = []
    if (!attempt.artifact || !attempt.walletRuntimeVersion || !attempt.consumerBrowserVersion || attempt.secretScan?.status !== 'passed') {
      reasons.push('Missing artifact, runtime or health evidence')
    }
    const requests = attempt.beaconRequests ?? []
    if (requests.length !== expectedBeaconOrder.length ||
        new Set(requests.map(request => request.requestId)).size !== requests.length ||
        requests.some((request, index) => request.requestId !== request.responseId ||
          request.operation + ':' + request.status !== expectedBeaconOrder[index]) ||
        requests[2]?.responseId !== attempt.signedRequests[0]?.id ||
        requests[6]?.responseId !== attempt.signedRequests[1]?.id) {
      reasons.push('Missing, mismatched, or stale Beacon request correlation')
    }
    if (!attempt.disconnectContract || !attempt.signingRejectionContract ||
        !attempt.recoveryAfterSigningRejection ||
        attempt.recoveryAfterSigningRejection.account.address !== fixture.address ||
        attempt.recoveryAfterSigningRejection.account.publicKey !== fixture.publicKey) {
      reasons.push('Missing rejection or disconnect recovery evidence')
    }
    return reasons
  }
}

export function umamiVerdict(values: unknown, stats: unknown, expectedAttempts?: number) {
  return evaluateWalletVerdict(umamiVerdictSpec, values, stats, {
    ...(expectedAttempts !== undefined ? { expectedAttempts } : {})
  })
}
