// Runs Beacon checks against installed lane directories and returns one result per check.
// As a command it is a development aid: `node e2e/beacon/run-checks.ts <dApp lane directory>
// <wallet lane directory> [check id ...]`. The release runner is scripts/run-beacon.ts.
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { localChecks } from './checks/local.ts'
import { matrixChecks } from './checks/matrix.ts'
import { Environment, type RelayCheck, type Tls } from './checks/scenario.ts'
import { walletPermissionChecks } from './checks/wallet-permissions.ts'
import { walletConnectChecks } from './checks/walletconnect.ts'
import { createLocalCertificate } from './support/tls.ts'

export type CheckStatus = 'pass' | 'fail' | 'not-applicable' | 'timeout'
export type CheckResult = { id: string; status: CheckStatus; detail: string; observed?: unknown; durationMs: number }

const localScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'checks', 'local.ts')
export const relayChecks: readonly RelayCheck[] = [...matrixChecks, ...walletPermissionChecks, ...walletConnectChecks]
export const localCheckIds = localChecks.map(check => check.id)
export const relayCheckIds = relayChecks.map(check => check.id)

/** Local checks run one per process, so a version that never finishes can be stopped. */
export function runLocalCheck(laneDirectory: string, id: string, timeoutMs = 240_000): Promise<CheckResult> {
  const started = Date.now()
  return new Promise(resolve => {
    execFile(process.execPath, [localScript, laneDirectory, id], { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, NODE_NO_WARNINGS: '1' } },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - started
        const line = stdout.trim().split('\n').at(-1) ?? ''
        try {
          resolve({ id, ...(JSON.parse(line) as Omit<CheckResult, 'id' | 'durationMs'>), durationMs })
        } catch {
          if (error && (error.killed || error.signal === 'SIGKILL')) resolve({ id, status: 'timeout', detail: 'The check did not finish within ' + timeoutMs + ' ms', durationMs })
          else resolve({ id, status: 'fail', detail: 'The check process produced no result: ' + String(error?.message ?? stderr).slice(0, 800), durationMs })
        }
      })
  })
}

export async function runRelayCheck(check: RelayCheck, lanes: { dapp: string; wallet: string }, tls: Tls, root: string, timeoutMs = check.timeoutMs ?? 180_000): Promise<CheckResult> {
  const started = Date.now()
  const environment = await Environment.create(lanes, tls, root, check.id)
  let timer: NodeJS.Timeout | undefined
  try {
    const outcome = await Promise.race([
      check.run(environment),
      new Promise<{ status: 'timeout'; detail: string }>(resolve => {
        timer = setTimeout(() => resolve({ status: 'timeout', detail: 'The check did not finish within ' + timeoutMs + ' ms' }), timeoutMs)
      })
    ])
    return { id: check.id, ...outcome, durationMs: Date.now() - started }
  } catch (error) {
    return { id: check.id, status: 'fail', detail: 'The check threw: ' + (error instanceof Error ? error.message : String(error)).slice(0, 1500), durationMs: Date.now() - started }
  } finally {
    clearTimeout(timer)
    await environment.close()
  }
}

/** Run the selected checks: local ones first, then relay checks a few at a time. */
export async function runChecks(options: {
  lanes: { dapp: string; wallet: string }
  ids?: readonly string[]
  concurrency?: number
  onResult?: (result: CheckResult) => void
}): Promise<CheckResult[]> {
  const selected = (id: string) => !options.ids || options.ids.includes(id)
  const results: CheckResult[] = []
  const record = (result: CheckResult) => { results.push(result); options.onResult?.(result) }
  const root = await mkdtemp(path.join(os.tmpdir(), 'beacon-checks-'))
  try {
    const queue: (() => Promise<CheckResult>)[] = [
      ...localChecks.filter(check => selected(check.id)).map(check => () => runLocalCheck(options.lanes.dapp, check.id))
    ]
    const relay = relayChecks.filter(check => selected(check.id))
    if (relay.length > 0) {
      const tls = await createLocalCertificate(root)
      queue.push(...relay.map(check => () => runRelayCheck(check, options.lanes, tls, root)))
    }
    const workers = Array.from({ length: Math.max(1, options.concurrency ?? 3) }, async () => {
      for (;;) {
        const next = queue.shift()
        if (!next) return
        record(await next())
      }
    })
    await Promise.all(workers)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  const order = [...localCheckIds, ...relayCheckIds]
  return results.sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dapp, wallet, ...ids] = process.argv.slice(2)
  if (!dapp || !wallet) throw new Error('Usage: run-checks.ts <dApp lane directory> <wallet lane directory> [check id ...]')
  const results = await runChecks({
    lanes: { dapp: path.resolve(dapp), wallet: path.resolve(wallet) },
    ...(ids.length ? { ids } : {}),
    onResult: result => console.log(result.status.padEnd(14), result.id, '(' + result.durationMs + ' ms)', result.detail)
  })
  if (process.env.BEACON_CHECK_OBSERVED) console.log(JSON.stringify(results, null, 2))
  process.exit(0)
}
