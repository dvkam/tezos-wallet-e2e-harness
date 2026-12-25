import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// One real-wallet run at a time on a machine. Such runs share public relays, RPC endpoints and
// wallet services, so a second run can make the first one fail for reasons no report explains.
// Tezbox runs are no exception. Only their chain is local: Temple still calls its own services and
// public RPC endpoints, and the other wallets pair over the public Beacon relays.
// The check and the wire measurement start no wallet.
export const needsRunLock = (target: string) => target !== 'check' && target !== 'wire'

export type RunLockHolder = {
  runId: string
  target: string
  lane: string
  startedAt: string
  directory: string
  pid: number
  startTicks?: string
  host: string
}

export type RunProcess = { pid: number; command: string; ageSeconds?: number }

// What a person needs to find a process: its PID, its command and how long it has been running.
export function describeProcess(pid: number): RunProcess {
  let command = ''
  let ageSeconds: number | undefined
  try {
    command = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' ').trim().slice(0, 160)
    const ticks = Number(startTicks(pid))
    const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0])
    // Linux reports start times in clock ticks, 100 per second on every supported platform.
    if (Number.isFinite(ticks) && Number.isFinite(uptime)) ageSeconds = Math.max(0, Math.round(uptime - ticks / 100))
  } catch { /* the process is gone or belongs to another user */ }
  return { pid, command, ...(ageSeconds === undefined ? {} : { ageSeconds }) }
}
const age = (seconds: number | undefined) => seconds === undefined ? '' : ', up ' + (seconds < 120 ? seconds + ' s' : Math.round(seconds / 60) + ' min')
export const describeRunProcess = (item: RunProcess) => 'pid ' + item.pid + ' (' + (item.command || 'command unknown') + age(item.ageSeconds) + ')'

// Every process the runner starts carries its run ID in the environment, also when it outlives the
// runner. Chromium and Electron overwrite the memory that /proc shows as their environment, so a
// browser or a desktop wallet is found by its profile directory instead, which lies in the report.
export function runProcesses(run: Pick<RunLockHolder, 'runId' | 'directory'>): RunProcess[] {
  const needle = Buffer.from('WALLET_RUN_ID=' + run.runId + '\0')
  const profiles = path.join(run.directory, 'profiles') + path.sep
  const found: RunProcess[] = []
  let names: string[]
  try { names = readdirSync('/proc') } catch { return found }
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue
    try {
      const environment = readFileSync('/proc/' + name + '/environ')
      if (Buffer.concat([environment, Buffer.from('\0')]).includes(needle) ||
        readFileSync('/proc/' + name + '/cmdline', 'utf8').includes(profiles)) found.push(describeProcess(Number(name)))
    } catch { /* gone, or not ours to read */ }
  }
  return found
}

export class RunLockHeld extends Error {
  holder: RunLockHolder
  constructor(file: string, holder: RunLockHolder) {
    super('Another real-wallet run holds the run lock: ' + holder.target + ' --lane ' + holder.lane + ', run ' + holder.runId +
      ', ' + describeRunProcess(describeProcess(holder.pid)) + ', started ' + holder.startedAt + ', report ' + holder.directory +
      '. Wait for it to finish or stop it. Lock file: ' + file)
    this.name = 'RunLockHeld'
    this.holder = holder
  }
}

// The runner is gone but processes it started are still running. They may still use the shared
// services, so the lock is not taken over. The message names them instead of leaving a silent wait.
export class RunLockOrphaned extends Error {
  holder: RunLockHolder
  processes: RunProcess[]
  constructor(file: string, holder: RunLockHolder, processes: RunProcess[]) {
    super('The run lock belongs to run ' + holder.runId + ' (' + holder.target + ' --lane ' + holder.lane + ', report ' + holder.directory +
      '). Its runner, pid ' + holder.pid + ', is gone, but ' + processes.length + ' of its processes still ' +
      (processes.length === 1 ? 'runs' : 'run') + ': ' + processes.map(describeRunProcess).join('; ') + '. Stop them, then start again. Lock file: ' + file)
    this.name = 'RunLockOrphaned'
    this.holder = holder
    this.processes = processes
  }
}

// Not TMPDIR on Linux: two shells with different values would each get a lock of their own.
export const defaultRunLock = () => process.env.WALLET_RUN_LOCK
  ? path.resolve(process.env.WALLET_RUN_LOCK)
  : path.join(process.platform === 'linux' ? '/tmp' : os.tmpdir(), 'tezos-wallet-e2e-harness-' + os.userInfo().uid, 'real-wallet.lock')

const hasCode = (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code

// The kernel start time tells a holder from a later process that got the same PID.
function startTicks(pid: number) {
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]
  } catch {
    return undefined
  }
}

function alive(holder: RunLockHolder) {
  try {
    process.kill(holder.pid, 0)
  } catch (error) {
    if (hasCode(error, 'ESRCH')) return false
  }
  const ticks = startTicks(holder.pid)
  return holder.startTicks === undefined || ticks === undefined || ticks === holder.startTicks
}

function read(file: string): RunLockHolder | undefined {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw error
  }
  try {
    const holder: RunLockHolder = JSON.parse(text)
    if (Number.isInteger(holder.pid) && holder.pid > 0 && typeof holder.runId === 'string') return holder
  } catch { /* reported below */ }
  throw new Error('The run lock at ' + file + ' is unreadable. Remove it only if no wallet run is active.')
}

// A hard link either creates the complete file or fails. The lock never exists half written.
function link(staged: string, target: string) {
  try {
    linkSync(staged, target)
    return true
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return false
    throw error
  }
}

// A live holder keeps the lock. So does a dead one whose processes are still running.
function refuse(file: string, holder: RunLockHolder) {
  if (alive(holder)) throw new RunLockHeld(file, holder)
  const left = runProcesses(holder)
  if (left.length) throw new RunLockOrphaned(file, holder, left)
}

const pause = (milliseconds: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds) }

export function acquireRunLock(file: string, run: Pick<RunLockHolder, 'runId' | 'target' | 'lane' | 'startedAt' | 'directory'>) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const holder: RunLockHolder = { ...run, pid: process.pid, startTicks: startTicks(process.pid), host: os.hostname() }
  const staged = file + '.' + process.pid + '.' + randomBytes(4).toString('hex')
  const takeover = file + '.takeover'
  writeFileSync(staged, JSON.stringify(holder, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  const held = (replaced?: RunLockHolder) => ({
    file, holder, replaced,
    release() {
      let current
      try { current = read(file) } catch { return }
      if (current?.runId === holder.runId && current.pid === holder.pid) rmSync(file, { force: true })
    }
  })
  try {
    for (let round = 0; round < 40; round++) {
      if (link(staged, file)) return held()
      const current = read(file)
      if (current === undefined) continue
      refuse(file, current)
      // The holder is gone. Only one run may remove its lock, or two could remove each other's.
      if (!link(staged, takeover)) {
        const other = read(takeover)
        const age = Date.now() - (statSync(takeover, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
        const abandoned = other === undefined || !alive(other) || age > 30_000
        if (abandoned) rmSync(takeover, { force: true })
        pause(50)
        continue
      }
      try {
        const again = read(file)
        if (again !== undefined) refuse(file, again)
        rmSync(file, { force: true })
        if (link(staged, file)) return held(again ?? current)
      } finally {
        rmSync(takeover, { force: true })
      }
    }
    throw new Error('Could not take the run lock at ' + file)
  } finally {
    rmSync(staged, { force: true })
  }
}

// node scripts/run-mutex.ts [lock file]: who holds the run lock, and is anything of that run still alive?
function isMainModule() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}
if (isMainModule()) {
  const file = process.argv[2] ? path.resolve(process.argv[2]) : defaultRunLock()
  try {
    const holder = read(file)
    console.log(JSON.stringify(holder === undefined ? { file, state: 'free' } : {
      file, state: alive(holder) ? 'held' : runProcesses(holder).length ? 'orphaned' : 'stale',
      holder, runner: alive(holder) ? describeProcess(holder.pid) : null, processes: runProcesses(holder)
    }, null, 2))
  } catch (error) {
    console.error(String(error))
    process.exitCode = 2
  }
}
