import { writeFileSync } from 'node:fs'
import type { RunReport } from './run-report.ts'

// Synchronous: a signal handler cannot run between the guard and the write.
export function publishAdapterResult(report: Pick<RunReport, 'status' | 'survivingProcesses'>, interrupted: boolean, destination: string) {
  // A run that leaves a process behind did not end cleanly, whatever its workflow did.
  if (report.survivingProcesses?.length) report.status = 'failed'
  if (interrupted) report.status = 'interrupted'
  writeFileSync(destination, JSON.stringify(report, null, 2) + '\n')
  return report.status === 'workflow-passed' || report.status === 'harness-checks-passed' ? 0 : 1
}
