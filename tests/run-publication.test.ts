import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { publishAdapterResult } from '../scripts/adapter-publication.ts'
import type { RunReport } from '../scripts/run-report.ts'

test('a run that left a process behind fails, and an interruption still names itself', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'run-publication-'))
  try {
    const file = path.join(root, 'result.json')
    const left = [{ pid: 1, command: 'wallet' }] as unknown as NonNullable<RunReport['survivingProcesses']>
    const publish = (report: Pick<RunReport, 'status' | 'survivingProcesses'>, interrupted = false) =>
      [publishAdapterResult(report, interrupted, file), JSON.parse(readFileSync(file, 'utf8')).status]
    assert.deepEqual(publish({ status: 'workflow-passed' }), [0, 'workflow-passed'])
    assert.deepEqual(publish({ status: 'harness-checks-passed', survivingProcesses: [] }), [0, 'harness-checks-passed'])
    assert.deepEqual(publish({ status: 'workflow-passed', survivingProcesses: left }), [1, 'failed'])
    assert.deepEqual(publish({ status: 'workflow-passed-with-wallet-findings', survivingProcesses: left }), [1, 'failed'])
    assert.deepEqual(publish({ status: 'workflow-passed', survivingProcesses: left }, true), [1, 'interrupted'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
