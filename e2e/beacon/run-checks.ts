// Runs Beacon checks against installed lane directories and returns one result per check.
// As a command it is a development aid: `node e2e/beacon/run-checks.ts <dApp lane directory>
// <wallet lane directory> [check id ...]`. The release runner is scripts/run-beacon.ts.
import { execFile, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { interopScenarios, publicSmoke } from './checks/interop.ts'
import { localChecks } from './checks/local.ts'
import { matrixChecks } from './checks/matrix.ts'
import { Environment, type RelayCheck, type Tls } from './checks/scenario.ts'
import { walletPermissionChecks } from './checks/wallet-permissions.ts'
import { walletConnectChecks } from './checks/walletconnect.ts'
import { createLocalCertificate } from './support/tls.ts'

// `error` means the check gave no verdict: it threw, a peer died, or its process left no result.
export type CheckStatus = 'pass' | 'fail' | 'not-applicable' | 'timeout' | 'error'
export type CheckResult = {
  id: string
  status: CheckStatus
  detail: string
  observed?: unknown
  durationMs: number
  /** Hosts outside this machine that a peer tried to reach and was refused. */
  refusedHosts?: string[]
  /** Uncaught errors and unhandled rejections in a peer. Each is a finding. */
  peerErrors?: string[]
}

const localScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'checks', 'local.ts')
export const relayChecks: readonly RelayCheck[] = [...matrixChecks, ...walletPermissionChecks, ...walletConnectChecks]
export const localCheckIds = localChecks.map(check => check.id)
export const relayCheckIds = relayChecks.map(check => check.id)
export const interopScenarioIds = interopScenarios.map(scenario => scenario.id)

// Everything a run has started and must not leave behind when it is interrupted.
const running = { children: new Set<ChildProcess>(), environments: new Set<Environment>(), roots: new Set<string>(), stopped: false }

/** Stop every check in flight: kill check processes and peers, close relays, remove scratch files. */
export async function stopChecks() {
  running.stopped = true
  for (const child of running.children) child.kill('SIGKILL')
  await Promise.all([...running.environments].map(environment => environment.close().catch(() => undefined)))
  await Promise.all([...running.roots].map(root => rm(root, { recursive: true, force: true }).catch(() => undefined)))
}

/** Local checks run one per process, so a version that never finishes can be stopped. */
export function runLocalCheck(laneDirectory: string, id: string, timeoutMs = 240_000): Promise<CheckResult> {
  const started = Date.now()
  return new Promise(resolve => {
    const child = execFile(process.execPath, [localScript, laneDirectory, id], { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, NODE_NO_WARNINGS: '1' } },
      (error, stdout, stderr) => {
        running.children.delete(child)
        const durationMs = Date.now() - started
        resolve({ id, ...localOutcome(stdout, error ? { killed: Boolean(error.killed), signal: error.signal ?? undefined, message: error.message } : undefined, String(stderr), timeoutMs), durationMs })
      })
    running.children.add(child)
  })
}

/**
 * Read the result line of a local check process. No readable result is an error, not a failure.
 * `killed` is true only when execFile's own time limit ended the process. A SIGKILL from elsewhere,
 * such as the system running out of memory, is an error: some lanes have a timeout on record.
 */
export function localOutcome(stdout: string, error: { killed: boolean; signal?: string; message: string } | undefined, stderr: string, timeoutMs: number): Omit<CheckResult, 'id' | 'durationMs'> {
  const line = stdout.trim().split('\n').at(-1) ?? ''
  try {
    const parsed = JSON.parse(line) as { status?: unknown; detail?: unknown; observed?: unknown }
    if (typeof parsed.detail === 'string' && ['pass', 'fail', 'not-applicable', 'error'].includes(String(parsed.status))) {
      return { status: parsed.status as CheckStatus, detail: parsed.detail, ...(parsed.observed === undefined ? {} : { observed: parsed.observed }) }
    }
  } catch { /* no result line */ }
  if (error?.killed && !running.stopped) return { status: 'timeout', detail: 'The check did not finish within ' + timeoutMs + ' ms' }
  return { status: 'error', detail: 'The check process produced no result: ' + (error?.message ?? stderr).slice(0, 800) }
}

export async function runRelayCheck(check: RelayCheck, lanes: { dapp: string; wallet: string; previous?: string }, tls: Tls, root: string, timeoutMs = check.timeoutMs ?? 180_000): Promise<CheckResult> {
  const started = Date.now()
  const environment = await Environment.create(lanes, tls, root, check.id, check.publicHosts)
  running.environments.add(environment)
  let timer: NodeJS.Timeout | undefined
  try {
    let outcome: Omit<CheckResult, 'id' | 'durationMs'>
    try {
      const run = check.run(environment)
      // After a timeout the check keeps running until its peers are gone; its late failure is not news.
      run.catch(() => undefined)
      outcome = await Promise.race([
        run,
        new Promise<{ status: 'timeout'; detail: string }>(resolve => {
          timer = setTimeout(() => resolve({ status: 'timeout', detail: 'The check did not finish within ' + timeoutMs + ' ms' }), timeoutMs)
        })
      ])
    } catch (error) {
      outcome = { status: 'error', detail: 'The check threw: ' + (error instanceof Error ? error.message : String(error)).slice(0, 1500) }
    }
    const findings = environment.findings()
    // A peer that ended without being stopped leaves the check without a verdict, whatever it concluded.
    if (findings.deadPeers.length && outcome.status !== 'error') {
      outcome = { status: 'error', detail: 'A peer died during the check: ' + findings.deadPeers.join(', ') + '. The check had concluded: ' + outcome.status + ' (' + outcome.detail.slice(0, 600) + ')' }
    }
    return {
      id: check.id, ...outcome, durationMs: Date.now() - started,
      ...(findings.refusedHosts.length ? { refusedHosts: findings.refusedHosts } : {}),
      ...(findings.peerErrors.length ? { peerErrors: findings.peerErrors } : {})
    }
  } finally {
    clearTimeout(timer)
    await environment.close()
    running.environments.delete(environment)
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
  running.roots.add(root)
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
        const next = running.stopped ? undefined : queue.shift()
        if (!next) return
        record(await next())
      }
    })
    await Promise.all(workers)
  } finally {
    await rm(root, { recursive: true, force: true })
    running.roots.delete(root)
  }
  const order = [...localCheckIds, ...relayCheckIds]
  return results.sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id))
}

/** Run the interoperability scenarios for one pairing of lanes, two at a time. */
export async function runInterop(options: {
  lanes: { dapp: string; wallet: string; previous?: string }
  ids?: readonly string[]
  onResult?: (result: CheckResult) => void
}): Promise<CheckResult[]> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'beacon-interop-'))
  running.roots.add(root)
  const results: CheckResult[] = []
  try {
    const tls = await createLocalCertificate(root)
    const queue = interopScenarios.filter(scenario => !options.ids || options.ids.includes(scenario.id))
    await Promise.all(Array.from({ length: 2 }, async () => {
      for (;;) {
        const scenario = running.stopped ? undefined : queue.shift()
        if (!scenario) return
        const result = await runRelayCheck(scenario, options.lanes, tls, root, 240_000)
        results.push(result)
        options.onResult?.(result)
      }
    }))
  } finally {
    await rm(root, { recursive: true, force: true })
    running.roots.delete(root)
  }
  return results.sort((left, right) => interopScenarioIds.indexOf(left.id) - interopScenarioIds.indexOf(right.id))
}

/** The one scenario that uses public relays. */
export async function runPublicSmoke(laneDirectory: string): Promise<CheckResult> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'beacon-public-smoke-'))
  running.roots.add(root)
  try {
    return await runRelayCheck(publicSmoke, { dapp: laneDirectory, wallet: laneDirectory }, await createLocalCertificate(root), root, 240_000)
  } finally {
    await rm(root, { recursive: true, force: true })
    running.roots.delete(root)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dapp, wallet, ...ids] = process.argv.slice(2)
  if (!dapp || !wallet) throw new Error('Usage: run-checks.ts <dApp lane directory> <wallet lane directory> [check id ...]')
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { void stopChecks().finally(() => process.exit(1)) })
  const results = await runChecks({
    lanes: { dapp: path.resolve(dapp), wallet: path.resolve(wallet) },
    ...(ids.length ? { ids } : {}),
    onResult: result => console.log(result.status.padEnd(14), result.id, '(' + result.durationMs + ' ms)', result.detail,
      result.peerErrors?.length ? '| uncaught in a peer: ' + result.peerErrors.join(' | ') : '')
  })
  if (process.env.BEACON_CHECK_OBSERVED) console.log(JSON.stringify(results, null, 2))
  process.exit(0)
}
