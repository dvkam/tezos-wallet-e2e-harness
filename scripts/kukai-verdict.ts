import { z } from 'zod'
import fixture from '../fixtures/account.json' with { type: 'json' }
import { lifecycleSteps } from './lifecycle-verdict.ts'
import {
  evaluateWalletVerdict,
  michelineSigningTypeCheck,
  stepResultSchema,
  type WalletVerdictSpec
} from './verdict-core.ts'

export const kukaiSteps = lifecycleSteps

const side = z.object({
  status: z.enum(['clean', 'failed', 'degraded']),
  findings: z.array(z.looseObject({
    kind: z.string(),
    detail: z.string(),
    endpoint: z.string().optional(),
    method: z.string().optional()
  })),
  canceledRequests: z.array(z.unknown())
})

export const kukaiMeasurement = z.looseObject({
  attempt: z.number().int().min(0),
  workflow: z.enum(['passed', 'failed']),
  steps: z.array(z.string()).optional(),
  stepResults: z.array(stepResultSchema).optional(),
  artifact: z.object({
    verified: z.literal(true),
    sourceCommit: z.literal('1b79adc438dd4b54f1526c489fcd154e1302f802'),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    filesSha256: z.string().regex(/^[a-f0-9]{64}$/)
  }),
  browserVersion: z.string().min(1),
  account: z.object({
    address: z.literal(fixture.address),
    publicKey: z.literal(fixture.publicKey),
    network: z.literal('mainnet')
  }),
  signed: z.object({
    requestedPayload: z.literal(fixture.payload),
    response: z.object({ signature: z.string(), signingType: z.unknown().optional() })
  }),
  health: z.object({
    scope: z.literal('wallet-startup-and-post-onboarding'),
    dapp: side,
    wallet: side,
    unattributed: z.array(z.unknown())
  }),
  secretScan: z.object({ status: z.literal('passed') })
})

type KukaiAttempt = z.infer<typeof kukaiMeasurement>

export const kukaiVerdictSpec: WalletVerdictSpec<KukaiAttempt> = {
  wallet: 'kukai',
  steps: kukaiSteps,
  healthScopes: ['wallet-startup-and-post-onboarding'],
  attemptSchema: kukaiMeasurement,
  artifactDigests: attempts => attempts.map(item => item.artifact.filesSha256),
  contractChecks: [michelineSigningTypeCheck<KukaiAttempt>()]
}

export function kukaiVerdict(values: unknown, stats: unknown, expectedAttempts?: number) {
  return evaluateWalletVerdict(kukaiVerdictSpec, values, stats, {
    ...(expectedAttempts !== undefined ? { expectedAttempts } : {})
  })
}
