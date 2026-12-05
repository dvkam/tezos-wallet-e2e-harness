import { z } from 'zod'
import fixture from '../fixtures/account.json' with { type: 'json' }
import { deriveAddress, verifySignature } from '../lib/oracle.ts'
import { kukaiHostedOrigin } from '../lib/kukai-hosted-origin.mjs'
import { kukaiMeasurement, kukaiSteps } from './kukai-verdict.ts'

const observation = kukaiMeasurement.omit({ artifact: true, account: true, steps: true }).extend({
  attempt: z.literal(0),
  distribution: z.literal('hosted'),
  artifact: z.undefined().optional(),
  steps: z.tuple([
    z.literal('onboarded disposable unfunded account'),
    ...kukaiSteps.slice(1).map(step => z.literal(step))
  ]),
  account: z.object({ address: z.string(), publicKey: z.string(), network: z.literal('mainnet') }),
  deployment: z.object({
    origin: z.literal(kukaiHostedOrigin),
    observedAt: z.iso.datetime(),
    embeddedBeaconSdk: z.string().min(1).nullable(),
    resources: z.array(z.object({
      path: z.string().regex(/^\/[\w./-]*$/),
      type: z.enum(['document', 'script', 'stylesheet']),
      sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable()
    })).refine(resources => resources.some(resource => resource.type === 'script' && resource.sha256 !== null))
  })
})
const statistics = z.object({ expected: z.literal(1), unexpected: z.literal(0), skipped: z.literal(0), flaky: z.literal(0) })

export function kukaiHostedVerdict(values: unknown, stats: unknown) {
  const evidence = z.tuple([observation]).safeParse(values)
  if (!statistics.safeParse(stats).success || !evidence.success) {
    return { workflow: 'failed', status: 'diagnostic-failed' as const, reasons: ['Require one complete hosted observation without skips or retries'] }
  }
  const [attempt] = evidence.data
  const { account, signed, health } = attempt
  const reasons: string[] = []
  try {
    if (account.address === fixture.address || deriveAddress(account.publicKey) !== account.address ||
        !verifySignature(fixture.payload, account.publicKey, signed.response.signature) ||
        verifySignature(fixture.payload.slice(0, -2) + '00', account.publicKey, signed.response.signature)) {
      reasons.push('Independent disposable account and exact signature verification failed')
    }
  } catch {
    reasons.push('Invalid hosted public identity')
  }
  for (const side of [health.dapp, health.wallet]) {
    if ((side.status === 'clean') !== (side.findings.length === 0)) reasons.push('Health status disagrees with findings')
  }
  if (reasons.length) return { workflow: 'failed', status: 'diagnostic-failed' as const, reasons }
  const status = health.dapp.status !== 'clean' ? 'workflow-passed-with-dapp-errors'
    : health.wallet.status !== 'clean' ? 'workflow-passed-with-wallet-findings'
    : health.unattributed.length > 0 ? 'workflow-passed-with-unattributed-findings'
    : signed.response.signingType !== 'micheline' ? 'workflow-passed-with-contract-findings'
    : 'workflow-passed'
  return { workflow: 'passed', status, deployment: attempt.deployment, reasons }
}
