import type { boundedTransferVerdict } from './bounded-transfer-verdict.ts'
import type { ConsumerLane } from './consumer-workspace.ts'
import type { RunSummary } from './failure-summary.ts'
import type { kukaiHostedVerdict } from './kukai-hosted-verdict.ts'
import type { kukaiTezboxVerdict } from './kukai-tezbox-verdict.ts'
import type { kukaiVerdict } from './kukai-verdict.ts'
import type { templeLifecycleReport } from './lifecycle-verdict.ts'
import type { pickerVerdict } from './picker-verdict.ts'
import type { requestsVerdict } from './requests-verdict.ts'
import type { RunProcess } from './run-mutex.ts'
import type { sandboxVerdict } from './sandbox-verdict.ts'
import type { shadownetVerdict } from './shadownet-verdict.ts'
import type { DesktopWalletName } from '../lib/desktop-wallets.ts'
import type { desktopVerdict } from './desktop-verdict.ts'
import type { desktopTezboxVerdict } from './desktop-tezbox-verdict.ts'
import type { WireResult } from './wire-budget.ts'

type LifecycleVerdict = ReturnType<typeof templeLifecycleReport | typeof kukaiVerdict | typeof kukaiHostedVerdict | typeof desktopVerdict>
type EvidenceVerdict = ReturnType<typeof boundedTransferVerdict | typeof kukaiTezboxVerdict | typeof desktopTezboxVerdict | typeof pickerVerdict | typeof requestsVerdict | typeof sandboxVerdict | typeof shadownetVerdict>
export type RunStatus = 'running' | 'interrupted' | 'failed' | 'harness-checks-passed'
  | (LifecycleVerdict | EvidenceVerdict)['status']

// Version 1 adds the run identity, times, stage timings and the log file. Earlier reports carry no version.
export const runReportSchemaVersion = 1

export type RunStage = {
  stage: string
  startedAt: string
  durationMs?: number
  loadAverage: number
  outcome: 'running' | 'passed' | 'failed' | 'interrupted'
  exit?: number | NodeJS.Signals | null
  outputHeldAfterExit?: true
}

export type RunReport = {
  schemaVersion: typeof runReportSchemaVersion
  runId: string
  startedAt: string
  endedAt?: string
  durationMs?: number
  log: string
  // One, five and fifteen minute load averages of the host, so slow steps can be told from a busy machine.
  host: { cpus: number; loadAverage: { start: number[]; end?: number[] } }
  stages: RunStage[]
  lane: ConsumerLane
  node: string
  os: { type: string; release: string; architecture: string }
  scope?: string
  distribution?: 'hosted' | 'tezbox-source-variant'
  qualifiesPinned?: false
  wallet?: 'kukai' | DesktopWalletName | { directory: string; name?: string; distribution?: 'store-installed'; sha256?: string }
  sandboxRun?: string
  stage?: string
  harnessCommit?: string
  dirtySource?: boolean
  temporaryWorkspace?: string
  sourceSha256?: string
  artifact?: unknown
  artifactAfter?: unknown
  appOrigin?: string
  walletOrigin?: string
  stats?: unknown
  attempts?: unknown[]
  lifecycleAttempts?: unknown[]
  lifecycle?: LifecycleVerdict
  summary?: RunSummary
  wire?: WireResult & { measurement?: unknown }
  shadownet?: ReturnType<typeof shadownetVerdict>
  requests?: ReturnType<typeof requestsVerdict>
  boundedTransfer?: ReturnType<typeof boundedTransferVerdict>
  picker?: ReturnType<typeof pickerVerdict>
  sandbox?: ReturnType<typeof sandboxVerdict>
  transfer?: ReturnType<typeof kukaiTezboxVerdict | typeof desktopTezboxVerdict>
  browserCleanup?: number[]
  sandboxCleanup?: string[]
  measurementReadErrors?: string[]
  error?: string
  workflowError?: string
  statisticsError?: string
  lifecycleEvidenceError?: string
  shadownetEvidenceError?: string
  requestsEvidenceError?: string
  boundedTransferEvidenceError?: string
  pickerEvidenceError?: string
  sandboxEvidenceError?: string
  previewCleanupError?: string
  profileCleanupError?: string
  workspaceCleanupError?: string
  serverCleanupError?: string
  walletCleanupError?: string
  sandboxCleanupError?: string
  survivingProcesses?: RunProcess[]
  browserCleanupError?: string
  cleanupError?: string
} & { [Status in RunStatus]: { status: Status } }[RunStatus]
