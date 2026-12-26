import { z } from 'zod'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'
import { preconditionPrefix } from '../e2e/chain/errors.ts'
import { knownFailures as pinnedKnownFailures, type KnownFailure } from '../e2e/chain/known-failures.ts'

// Judges one lane's chain evidence. A lane passes only when every pinned case ran once and all
// of its checks held. A case that is missing, ran twice, crashed or made no check fails the lane.
// Failed checks on the pinned list of known failures do not fail the lane, but they give it
// another status than a clean pass. The list excuses exactly the checks it names on the lanes it
// names, and an entry whose check holds again fails the lane until the entry is removed.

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
  knownFailures?: readonly KnownFailure[]
}) {
  const ids = expected.caseIds ?? chainCaseIds
  const known = (expected.knownFailures ?? pinnedKnownFailures).filter(entry => (entry.lanes as readonly string[]).includes(expected.lane))
  const parsed = chainEvidenceSchema.safeParse(value)
  if (!parsed.success) {
    return {
      status: 'chain-failed' as const,
      reasons: ['The chain evidence is malformed: ' + parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; ')],
      counts: { expected: ids.length, passed: 0, failed: 0, error: 0, notRun: ids.length },
      knownFailures: [] as { case: string; check: string; reason: string }[],
      cases: ids.map(id => ({ id, status: 'not-run' as ChainCaseStatus, failedChecks: [] as string[], error: undefined as string | undefined }))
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
  const pinned = new Set(ids)
  for (const result of evidence.cases) {
    if (!pinned.has(result.id)) reasons.push('Unknown case in the evidence: ' + result.id)
  }
  for (const entry of known) if (!pinned.has(entry.case)) reasons.push('A known failure names an unknown case: ' + entry.case)
  const excused: { case: string; check: string; reason: string }[] = []
  const cases = ids.map(id => {
    const matches = evidence.cases.filter(result => result.id === id)
    const [result] = matches
    if (!result) {
      reasons.push('Not run: ' + id)
      return { id, status: 'not-run' as ChainCaseStatus, failedChecks: [] as string[], error: undefined as string | undefined }
    }
    if (matches.length > 1) reasons.push('Ran ' + matches.length + ' times: ' + id)
    const failedChecks = result.checks.filter(item => !item.ok).map(item => item.name)
    // Recompute the status from the checks. The recorded status alone is not trusted.
    let status: ChainCaseStatus = result.status
    if (status === 'passed' && (failedChecks.length || !result.checks.length)) status = 'failed'
    if (matches.length > 1 && status === 'passed') status = 'failed'
    const listed = known.filter(entry => entry.case === id)
    const isListed = (name: string) => listed.some(entry => entry.check === name)
    if (status === 'error' && result.error?.startsWith(preconditionPrefix)) {
      reasons.push('Precondition not met, so the case shows nothing: ' + id + ' (' + result.error.slice(preconditionPrefix.length, 400) + ')')
    } else if (status === 'error') reasons.push('Crashed: ' + id + (result.error ? ' (' + result.error.slice(0, 200) + ')' : ''))
    else if (status === 'failed') {
      // Only the checks on the list are excused. Anything else that failed in the case fails the lane.
      const unexpected = failedChecks.filter(name => !isListed(name))
      if (unexpected.length || !failedChecks.length || matches.length > 1) {
        reasons.push('Failed: ' + id + ' (' + (unexpected.length ? unexpected.join('; ').slice(0, 300) : failedChecks.length ? 'ran more than once' : 'no check') + ')')
      }
      for (const name of failedChecks.filter(isListed)) excused.push({ case: id, check: name, reason: listed.find(entry => entry.check === name)!.reason })
    }
    // An entry must describe a check that still fails. One that holds, or is no longer made, is out of date.
    if (status !== 'error') {
      for (const entry of listed) {
        if (failedChecks.includes(entry.check)) continue
        const made = result.checks.some(item => item.name === entry.check)
        reasons.push('Known failure ' + (made ? 'holds again' : 'was not checked') + ' on ' + expected.lane + ': ' + id + ' (' + entry.check + '). Remove this entry.')
      }
    }
    return { id, status, failedChecks, error: status === 'error' ? (result.error ?? 'crashed').slice(0, 300) : undefined }
  })
  const count = (status: ChainCaseStatus) => cases.filter(item => item.status === status).length
  return {
    status: reasons.length ? 'chain-failed' as const : excused.length ? 'chain-known-failures' as const : 'chain-passed' as const,
    reasons,
    counts: { expected: ids.length, passed: count('passed'), failed: count('failed'), error: count('error'), notRun: count('not-run') },
    // The failed checks the list excused in this run. Always reported, whatever the status.
    knownFailures: excused,
    cases
  }
}

/** Only a clean pass and a run whose failures are all on the pinned list exit 0. */
export const chainExitCode = (status: string) => status === 'chain-passed' || status === 'chain-known-failures' || status === 'control-caught' ? 0 : 1
export type ChainVerdict = ReturnType<typeof chainVerdict>
