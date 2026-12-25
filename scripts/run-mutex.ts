import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// One real-wallet run at a time on a machine. Such runs share public relays, RPC endpoints and
// wallet services, so a second run can make the first one fail for reasons no report explains.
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

export class RunLockHeld extends Error {
  holder: RunLockHolder
  constructor(file: string, holder: RunLockHolder) {
    super('Another real-wallet run holds the run lock: ' + holder.target + ' --lane ' + holder.lane + ', run ' + holder.runId +
      ', pid ' + holder.pid + ', started ' + holder.startedAt + ', report ' + holder.directory +
      '. Wait for it to finish or stop it. Lock file: ' + file)
    this.name = 'RunLockHeld'
    this.holder = holder
  }
}

export const defaultRunLock = () => process.env.WALLET_RUN_LOCK
  ? path.resolve(process.env.WALLET_RUN_LOCK)
  : path.join(os.tmpdir(), 'tezos-wallet-e2e-harness-' + os.userInfo().uid, 'real-wallet.lock')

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
      if (alive(current)) throw new RunLockHeld(file, current)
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
        if (again !== undefined && alive(again)) throw new RunLockHeld(file, again)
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
