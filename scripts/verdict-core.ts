import { z } from 'zod'
import fixture from '../fixtures/account.json' with { type: 'json' }
import { deriveAddress, verifySignature } from '../lib/oracle.ts'
import type { DesktopWalletName } from '../lib/desktop-wallets.ts'
import { blockingClasses, classifyCapturedFindings, classifyLifecycleFindings, describeBlockingClass, hasBlockingWalletFindings } from './ambient-findings.ts'

export type WalletName = 'temple' | 'kukai' | DesktopWalletName

// Older measurements carry no timing. A recorded timing must be well formed.
const stepTiming = { startedAt: z.iso.datetime().optional(), durationMs: z.number().int().min(0).optional() }
export const stepResultSchema = z.discriminatedUnion('status', [
  z.object({ step: z.string().min(1), status: z.literal('passed'), detail: z.unknown().optional(), ...stepTiming }),
  z.object({ step: z.string().min(1), status: z.literal('failed'), error: z.string().optional(), detail: z.unknown().optional(), ...stepTiming }),
  z.object({ step: z.string().min(1), status: z.literal('skipped'), reason: z.string().optional() })
])
export type StepResult = z.infer<typeof stepResultSchema>

export const passedStepResults = (steps: readonly string[]): StepResult[] =>
  steps.map(step => ({ step, status: 'passed' }))

export const healthSideSchema = z.object({
  status: z.enum(['clean', 'failed', 'degraded']),
  findings: z.array(z.unknown()),
  canceledRequests: z.array(z.unknown())
})

export const healthEvidenceSchema = z.object({
  scope: z.string().min(1),
  dapp: healthSideSchema,
  wallet: healthSideSchema,
  unattributed: z.array(z.unknown()).optional()
})

export const accountEvidenceSchema = z.object({
  address: z.string().min(1),
  publicKey: z.string().min(1),
  network: z.string().min(1)
})

export const signedRequestSchema = z.object({
  id: z.string().min(1).optional(),
  requestedPayload: z.string().min(1),
  signature: z.string().min(1),
  signingType: z.unknown().optional()
})

export const singleSignedSchema = z.object({
  requestedPayload: z.string().min(1),
  response: z.object({
    id: z.string().min(1).optional(),
    signature: z.string().min(1),
    signingType: z.unknown().optional()
  })
})

export const baseAttemptSchema = z.looseObject({
  attempt: z.number().int().min(0),
  workflow: z.enum(['passed', 'failed']),
  steps: z.array(z.string()).optional(),
  stepResults: z.array(stepResultSchema).optional(),
  account: accountEvidenceSchema.optional(),
  signed: singleSignedSchema.optional(),
  signedRequests: z.array(signedRequestSchema).optional(),
  signingTypeContract: z.object({ expected: z.literal('micheline'), observed: z.unknown() }).optional(),
  health: healthEvidenceSchema.nullable()
})
export type BaseWalletAttempt = z.infer<typeof baseAttemptSchema>

export type SignedRecord = z.infer<typeof signedRequestSchema>

export type ContractFinding = {
  attempt: number
  source: 'contract'
  finding: { expected: string; observed: unknown }
}

export type ContractCheck<TAttempt extends BaseWalletAttempt = BaseWalletAttempt> = {
  name: string
  check: (attempt: TAttempt) => { expected: string; observed: unknown }[]
}

export type SignatureSource = 'signed' | 'signedRequests'

export type WalletVerdictSpec<TAttempt extends BaseWalletAttempt = BaseWalletAttempt> = {
  wallet: WalletName
  steps: readonly string[]
  expectedAttempts?: number
  healthScopes: readonly string[]
  signatureSource?: SignatureSource
  requiredSignatures?: number
  requireDistinctSignatureIds?: boolean
  expectedAccount?: { address: string; publicKey: string; network: string }
  expectedPayload?: string
  attemptSchema?: z.ZodType<TAttempt>
  artifactDigests: (attempts: readonly TAttempt[], fallbackDigest?: unknown) => readonly unknown[]
  contractChecks?: readonly ContractCheck<TAttempt>[]
  extraChecks?: (attempt: TAttempt) => string[]
}

export type WalletVerdictStatus =
  | 'workflow-passed'
  | 'workflow-passed-with-dapp-errors'
  | 'workflow-passed-with-wallet-findings'
  | 'workflow-passed-with-unattributed-findings'
  | 'workflow-passed-with-contract-findings'
  | 'workflow-passed-without-ambient-baseline'
  | 'diagnostic-failed'

export function parseRepeatCount(raw: string | undefined, defaultRepeats = 3): number {
  if (raw === undefined || raw === '') return defaultRepeats
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('Repeat count must be a positive integer')
  }
  return value
}

export function extractSignedRecords(
  attempt: BaseWalletAttempt,
  source: SignatureSource = 'signed'
): SignedRecord[] {
  if (source === 'signedRequests') {
    return Array.isArray(attempt.signedRequests) ? attempt.signedRequests : []
  }
  if (attempt.signed) {
    return [{
      ...(attempt.signed.response.id ? { id: attempt.signed.response.id } : {}),
      requestedPayload: attempt.signed.requestedPayload,
      signature: attempt.signed.response.signature,
      signingType: attempt.signed.response.signingType
    }]
  }
  return []
}

export function michelineSigningTypeCheck<TAttempt extends BaseWalletAttempt>(
  options: { signatureSource?: SignatureSource; requireSummary?: boolean } = {}
): ContractCheck<TAttempt> {
  const signatureSource = options.signatureSource ?? 'signed'
  const requireSummary = options.requireSummary ?? false
  return {
    name: 'micheline-signing-type',
    check(attempt) {
      const records = extractSignedRecords(attempt, signatureSource)
      const observedValues: unknown[] = records.map(record => record.signingType ?? null)
      if (attempt.signingTypeContract || (requireSummary && attempt.workflow === 'passed')) {
        const summaryObserved = attempt.signingTypeContract?.observed ?? null
        const sameSingleRecord = records.length === 1 && (records[0]!.signingType ?? null) === summaryObserved
        if (!sameSingleRecord) {
          observedValues.push(summaryObserved)
        }
      }
      return observedValues
        .filter(observed => observed !== 'micheline')
        .map(observed => ({ expected: 'micheline', observed }))
    }
  }
}

function stepsMatch(attempt: BaseWalletAttempt, expectedSteps: readonly string[]): boolean {
  if (attempt.stepResults) {
    if (attempt.stepResults.length !== expectedSteps.length) return false
    const allPassed = attempt.stepResults.every((result, index) =>
      result.status === 'passed' && result.step === expectedSteps[index]
    )
    if (!allPassed) return false
    if (attempt.steps && JSON.stringify(attempt.steps) !== JSON.stringify(expectedSteps)) return false
    return true
  }
  if (!attempt.steps) return false
  return JSON.stringify(attempt.steps) === JSON.stringify(expectedSteps)
}

function verifyAttemptSignatures(
  attempt: BaseWalletAttempt,
  expectedAccount: { address: string; publicKey: string; network: string },
  expectedPayload: string,
  requiredSignatures: number,
  requireDistinctIds: boolean,
  signatureSource: SignatureSource
): string[] {
  const reasons: string[] = []
  const account = attempt.account
  if (!account ||
      account.address !== expectedAccount.address ||
      account.publicKey !== expectedAccount.publicKey ||
      account.network !== expectedAccount.network ||
      deriveAddress(account.publicKey) !== account.address) {
    reasons.push('Independent account identity verification failed')
    return reasons
  }
  const records = extractSignedRecords(attempt, signatureSource)
  if (records.length !== requiredSignatures) {
    reasons.push(`Expected ${requiredSignatures} signed payload record(s), observed ${records.length}`)
    return reasons
  }
  if (requireDistinctIds) {
    const ids = records.map(record => record.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
    if (ids.length !== records.length || new Set(ids).size !== records.length) {
      reasons.push('Signed requests must carry distinct non-empty IDs')
    }
  }
  const alteredPayload = expectedPayload.slice(0, -2) + '00'
  for (const record of records) {
    if (record.requestedPayload !== expectedPayload) {
      reasons.push('Recorded payload does not match expected challenge bytes')
      continue
    }
    if (!verifySignature(expectedPayload, account.publicKey, record.signature)) {
      reasons.push('Independent exact-byte signature verification failed')
    }
    if (verifySignature(alteredPayload, account.publicKey, record.signature)) {
      reasons.push('Changed-payload negative control was not rejected')
    }
  }
  return reasons
}

export function evaluateWalletVerdict<TAttempt extends BaseWalletAttempt>(
  spec: WalletVerdictSpec<TAttempt>,
  values: unknown,
  stats: unknown,
  options: { artifactSha256?: unknown; expectedAttempts?: number } = {}
) {
  const expectedAttempts = options.expectedAttempts ?? spec.expectedAttempts ?? 3
  const expectedAccount = spec.expectedAccount ?? {
    address: fixture.address,
    publicKey: fixture.publicKey,
    network: 'mainnet'
  }
  const expectedPayload = spec.expectedPayload ?? fixture.payload
  const signatureSource = spec.signatureSource ?? 'signed'
  const requiredSignatures = spec.requiredSignatures ?? 1
  const requireDistinctIds = spec.requireDistinctSignatureIds ?? false
  const contractChecks = spec.contractChecks ?? [michelineSigningTypeCheck<TAttempt>({ signatureSource })]

  const statisticsSchema = z.object({
    expected: z.literal(expectedAttempts),
    unexpected: z.literal(0),
    skipped: z.literal(0),
    flaky: z.literal(0)
  })
  const reasons: string[] = []
  if (!statisticsSchema.safeParse(stats).success) {
    reasons.push(`Invalid run statistics: require ${expectedAttempts} passing attempt(s) with zero skips, failures, or retries`)
  }

  const schema = (spec.attemptSchema ?? (baseAttemptSchema as unknown as z.ZodType<TAttempt>))
  const parsed = z.array(schema).safeParse(values)
  const rawAttempts = (Array.isArray(values) ? values : []) as TAttempt[]
  if (!parsed.success) {
    reasons.push(`Missing or invalid ${spec.wallet} evidence: ` + parsed.error.message)
    const fallbackContracts: ContractFinding[] = []
    for (const item of rawAttempts) {
      const base = baseAttemptSchema.safeParse(item)
      if (base.success && base.data.signingTypeContract && base.data.signingTypeContract.observed !== 'micheline') {
        fallbackContracts.push({
          attempt: base.data.attempt,
          source: 'contract',
          finding: { expected: 'micheline', observed: base.data.signingTypeContract.observed ?? null }
        })
      }
    }
    const captured = classifyCapturedFindings(spec.wallet, values, options.artifactSha256)
    const findings = fallbackContracts.length
      ? { ...captured, protocol: [...fallbackContracts, ...captured.protocol] }
      : captured
    const blocking = blockingClasses(findings)
    return {
      workflow: 'failed' as const,
      status: 'diagnostic-failed' as WalletVerdictStatus,
      attempts: rawAttempts,
      reasons: [...reasons, ...blocking.map(describeBlockingClass)],
      blocking,
      findings
    }
  }

  const attempts = parsed.data
  if (attempts.length !== expectedAttempts) {
    const label = expectedAttempts === 3 ? 'three (3)' : String(expectedAttempts)
    reasons.push(`Expected ${label} attempt measurement(s), observed ${attempts.length}`)
  }
  const attemptIds = new Set(attempts.map(item => item.attempt))
  if (attemptIds.size !== expectedAttempts || attempts.some(item => item.attempt < 0 || item.attempt >= expectedAttempts)) {
    reasons.push(`Expected ${expectedAttempts} distinct attempt IDs in range 0..${expectedAttempts - 1}`)
  }

  for (const attempt of attempts) {
    if (attempt.workflow !== 'passed') {
      reasons.push(`Attempt ${attempt.attempt} did not pass`)
    }
    if (attempt.health) {
      if (!spec.healthScopes.includes(attempt.health.scope)) {
        reasons.push(`Unexpected health scope: ${attempt.health.scope}`)
      }
      for (const side of [attempt.health.dapp, attempt.health.wallet]) {
        if ((side.status === 'clean') !== (side.findings.length === 0)) {
          reasons.push('Health status disagrees with findings')
        }
      }
    } else if (attempt.workflow === 'passed') {
      reasons.push(`Attempt ${attempt.attempt} is missing health evidence`)
    }

    if (attempt.workflow === 'passed') {
      if (!stepsMatch(attempt, spec.steps)) {
        reasons.push(`Attempt ${attempt.attempt} has incomplete, failed, or reordered steps`)
      }
      reasons.push(
        ...verifyAttemptSignatures(attempt, expectedAccount, expectedPayload, requiredSignatures, requireDistinctIds, signatureSource)
      )
      if (spec.extraChecks) {
        reasons.push(...spec.extraChecks(attempt))
      }
    }
  }

  const sortedAttempts = [...attempts].sort((a, b) => a.attempt - b.attempt)
  const contractFindings: ContractFinding[] = sortedAttempts.flatMap(attempt =>
    contractChecks.flatMap(check =>
      check.check(attempt).map(finding => ({
        attempt: attempt.attempt,
        source: 'contract' as const,
        finding
      }))
    )
  )

  const digests = spec.artifactDigests(attempts, options.artifactSha256)
  const findings = classifyLifecycleFindings(spec.wallet, digests, rawAttempts, contractFindings)
  // The status names one class. The reasons name every blocking class and its count.
  const blocking = blockingClasses(findings)

  if (reasons.length > 0) {
    return {
      workflow: 'failed' as const,
      status: 'diagnostic-failed' as WalletVerdictStatus,
      attempts: rawAttempts,
      reasons: [...reasons, ...blocking.map(describeBlockingClass)],
      blocking,
      findings
    }
  }

  const dappErrors = findings.dapp.length > 0
  const walletErrors = hasBlockingWalletFindings(findings)
  const unattributedErrors = attempts.some(item => (item.health?.unattributed?.length ?? 0) > 0)
  const contractErrors = contractFindings.length > 0

  const status: WalletVerdictStatus = dappErrors ? 'workflow-passed-with-dapp-errors'
    : walletErrors ? 'workflow-passed-with-wallet-findings'
    : unattributedErrors ? 'workflow-passed-with-unattributed-findings'
    : contractErrors ? 'workflow-passed-with-contract-findings'
    : !findings.baselineMatched ? 'workflow-passed-without-ambient-baseline'
    : 'workflow-passed'

  return {
    workflow: 'passed' as const,
    status,
    attempts: rawAttempts,
    reasons: blocking.map(describeBlockingClass),
    blocking,
    findings
  }
}
