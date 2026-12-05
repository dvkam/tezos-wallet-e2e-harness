import {
  evaluateWalletVerdict,
  michelineSigningTypeCheck,
  type WalletVerdictSpec
} from './verdict-core.ts'

export const lifecycleSteps = [
  'onboarded public test account',
  'permission rejected; account remains absent',
  'permission recovery; exact independent identity',
  'authorized account survives reload',
  'signature verified; changed-payload negative control rejected',
  'signing rejected; account preserved',
  'disconnect clears account across reload'
] as const

export const templeVerdictSpec: WalletVerdictSpec = {
  wallet: 'temple',
  steps: lifecycleSteps,
  healthScopes: ['wallet-startup-and-post-onboarding', 'post-onboarding'],
  artifactDigests: (_attempts, fallbackDigest) => [fallbackDigest],
  contractChecks: [michelineSigningTypeCheck()]
}

export function templeLifecycleReport(
  values: unknown[],
  stats: unknown,
  artifactSha256: unknown,
  expectedAttempts?: number
) {
  return evaluateWalletVerdict(templeVerdictSpec, values, stats, {
    artifactSha256,
    ...(expectedAttempts !== undefined ? { expectedAttempts } : {})
  })
}

export function lifecycleVerdict(
  values: unknown,
  stats: unknown,
  artifactSha256: unknown,
  expectedAttempts?: number
) {
  const result = evaluateWalletVerdict(templeVerdictSpec, values, stats, {
    artifactSha256,
    ...(expectedAttempts !== undefined ? { expectedAttempts } : {})
  })
  if (result.status === 'diagnostic-failed') {
    throw new Error(result.reasons.join('; '))
  }
  return result
}
