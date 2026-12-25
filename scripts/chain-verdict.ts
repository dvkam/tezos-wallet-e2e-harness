import { z } from 'zod'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'

// Judges one lane's chain evidence. A lane passes only when every pinned case ran once and all
// of its checks held. A case that is missing, ran twice, crashed or made no check fails the lane.

const check = z.object({ name: z.string().min(1), ok: z.boolean(), detail: z.string().optional() })
const caseResult = z.object({
  id: z.string().min(1),
  status: z.enum(['passed', 'failed', 'error']),
  checks: z.array(check),
  observation: z.record(z.string(), z.unknown()),
  evidence: z.record(z.string(), z.unknown()),
  durationMs: z.number().nonnegative(),
  error: z.string().optional()
})
export const chainEvidenceSchema = z.object({
  schema: z.literal(1),
  lane: z.string(),
  sandboxRun: z.string(),
  seed: z.number().int(),
  installed: z.record(z.string(), z.object({ version: z.string(), directory: z.string(), commitHash: z.string().optional() })),
  chain: z.object({ image: z.string(), chainId: z.string(), protocol: z.string(), finalLevel: z.number().int() }),
  registered: z.array(z.string()),
  cases: z.array(caseResult)
})
export type ChainEvidence = z.infer<typeof chainEvidenceSchema>
export type ChainCaseStatus = 'passed' | 'failed' | 'error' | 'not-run'

export const requiredSdkPackages = [
  '@taquito/core', '@taquito/http-utils', '@taquito/local-forging', '@taquito/michel-codec',
  '@taquito/michelson-encoder', '@taquito/rpc', '@taquito/signer', '@taquito/taquito', '@taquito/utils'
] as const

export function chainVerdict(value: unknown, expected: {
  lane: string
  sandboxRun: string
  taquito: string
  // The pinned source commit of the remote lane. Packages that carry a build stamp must carry this one.
  commit?: string
  caseIds?: readonly string[]
}) {
  const ids = expected.caseIds ?? chainCaseIds
  const parsed = chainEvidenceSchema.safeParse(value)
  if (!parsed.success) {
    return {
      status: 'chain-failed' as const,
      reasons: ['The chain evidence is malformed: ' + parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; ')],
      counts: { expected: ids.length, passed: 0, failed: 0, error: 0, notRun: ids.length },
      cases: ids.map(id => ({ id, status: 'not-run' as ChainCaseStatus, failedChecks: [] as string[] }))
    }
  }
  const evidence = parsed.data
  const reasons: string[] = []
  if (evidence.lane !== expected.lane) reasons.push('The evidence is for lane ' + evidence.lane + ', not ' + expected.lane)
  if (evidence.sandboxRun !== expected.sandboxRun) reasons.push('The evidence belongs to another sandbox run')
  for (const name of requiredSdkPackages) {
    const installed = evidence.installed[name]
    if (!installed) reasons.push('No installed version recorded for ' + name)
    else if (installed.version !== expected.taquito) reasons.push(name + ' is ' + installed.version + ', but the lane pins ' + expected.taquito)
    else if (expected.commit && installed.commitHash && installed.commitHash !== expected.commit) {
      reasons.push(name + ' was built from ' + installed.commitHash + ', but the lane pins ' + expected.commit)
    }
  }
  if (expected.commit && !requiredSdkPackages.some(name => evidence.installed[name]?.commitHash === expected.commit)) {
    reasons.push('No installed package carries the pinned commit ' + expected.commit)
  }
  if (JSON.stringify(evidence.registered) !== JSON.stringify(ids)) {
    reasons.push('The case registry in the run differs from the pinned case list')
  }
  const known = new Set(ids)
  for (const result of evidence.cases) {
    if (!known.has(result.id)) reasons.push('Unknown case in the evidence: ' + result.id)
  }
  const cases = ids.map(id => {
    const matches = evidence.cases.filter(result => result.id === id)
    const [result] = matches
    if (!result) {
      reasons.push('Not run: ' + id)
      return { id, status: 'not-run' as ChainCaseStatus, failedChecks: [] as string[] }
    }
    if (matches.length > 1) reasons.push('Ran ' + matches.length + ' times: ' + id)
    const failedChecks = result.checks.filter(item => !item.ok).map(item => item.name)
    // Recompute the status from the checks. The recorded status alone is not trusted.
    let status: ChainCaseStatus = result.status
    if (status === 'passed' && (failedChecks.length || !result.checks.length)) status = 'failed'
    if (matches.length > 1 && status === 'passed') status = 'failed'
    if (status === 'error') reasons.push('Crashed: ' + id + (result.error ? ' (' + result.error.slice(0, 200) + ')' : ''))
    else if (status === 'failed') {
      reasons.push('Failed: ' + id + ' (' + (failedChecks.length ? failedChecks.join('; ').slice(0, 300) : 'no check') + ')')
    }
    return { id, status, failedChecks }
  })
  const count = (status: ChainCaseStatus) => cases.filter(item => item.status === status).length
  return {
    status: reasons.length ? 'chain-failed' as const : 'chain-passed' as const,
    reasons,
    counts: { expected: ids.length, passed: count('passed'), failed: count('failed'), error: count('error'), notRun: count('not-run') },
    cases
  }
}
export type ChainVerdict = ReturnType<typeof chainVerdict>
