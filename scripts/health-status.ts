import { blockingClasses, classifyLifecycleFindings, describeBlockingClass, hasBlockingWalletFindings } from './ambient-findings.ts'

type Side = { status: string; findings?: unknown[] }
export type TempleHealth = { dapp: Side; wallet: Side; unattributed?: unknown[] }

// The lifecycle rules for one Temple workflow: a wallet finding passes only as a reviewed ambient
// service finding for this wallet artifact, and an artifact without a reviewed baseline cannot pass.
export function templeHealthStatus(health: TempleHealth, artifactSha256: unknown) {
  const findings = classifyLifecycleFindings('temple', [artifactSha256], [{
    attempt: 0,
    health: {
      wallet: { findings: health.wallet.findings ?? [] },
      dapp: { findings: health.dapp.findings ?? [] },
      unattributed: health.unattributed ?? []
    }
  }])
  const blocking = blockingClasses(findings)
  // A side that reports a problem without a record of it cannot be classified. It stays blocking.
  const unexplained = (side: Side) => side.status !== 'clean' && !side.findings?.length
  const reasons = [
    ...blocking.map(describeBlockingClass),
    ...(unexplained(health.dapp) ? ['dApp health is not clean and records no findings'] : []),
    ...(unexplained(health.wallet) ? ['Wallet health is not clean and records no findings'] : [])
  ]
  const status = findings.dapp.length || unexplained(health.dapp) ? 'workflow-passed-with-dapp-errors' as const
    : hasBlockingWalletFindings(findings) || unexplained(health.wallet) ? 'workflow-passed-with-wallet-findings' as const
    : health.unattributed?.length ? 'workflow-passed-with-unattributed-findings' as const
    : !findings.baselineMatched ? 'workflow-passed-without-ambient-baseline' as const
    : 'workflow-passed' as const
  return { status, findings, blocking, reasons }
}
