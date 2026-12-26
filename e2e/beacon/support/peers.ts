// Starts Beacon peers (see peer.ts) and talks to them over IPC.
import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HttpRecord } from './http-record.ts'

const peerScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'peer.ts')

export type PeerEvent = { name: string; data: any; at: number }
export type PeerError = { name: string; message: string; errorType?: string; code?: unknown; reason?: unknown }
export type Outcome = { result?: any; error?: PeerError }

export class PeerCommandError extends Error {
  readonly detail: PeerError
  constructor(command: string, detail: PeerError) {
    super(command + ' failed: ' + detail.name + ': ' + detail.message)
    this.detail = detail
  }
}

export type PeerRole = 'dapp' | 'wallet' | 'walletconnect'

export type Peer = {
  role: PeerRole
  events: PeerEvent[]
  /** Uncaught errors and unhandled rejections the process reported. */
  uncaught: string[]
  /** Connections to other machines that the process tried and was refused. */
  refused: { host: string; port?: number }[]
  /** Every Matrix request the SDK made, with the answer or the error it got. */
  http: HttpRecord[]
  /** How the process ended when nobody stopped it, for example "exited with code 1". Undefined while it runs and after kill(). */
  died(): string | undefined
  /** Index of the next event: pass it as `since` to ignore what already happened. */
  mark(): number
  command(command: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<any>
  call(method: string, ...args: unknown[]): Promise<any>
  /** Start a client call. `done` settles with its outcome and never rejects. */
  background(method: string, ...args: unknown[]): Promise<{ done: Promise<Outcome> }>
  waitFor(name: string, options?: { where?: (data: any) => boolean; since?: number; timeoutMs?: number }): Promise<any>
  count(name: string, where?: (data: any) => boolean, since?: number): number
  kill(): Promise<void>
}

export async function spawnPeer(options: {
  role: PeerRole
  laneDirectory: string
  storageFile: string
  config: Record<string, unknown>
  caPath?: string
  /** Receives the way to stop the process as soon as it exists. It loads the SDK before it reports ready, and may never get there. */
  onFork?: (kill: () => Promise<void>) => void
}): Promise<Peer> {
  const child: ChildProcess = fork(peerScript, [options.role, options.laneDirectory, options.storageFile, JSON.stringify(options.config)], {
    env: { ...process.env, ...(options.caPath ? { NODE_EXTRA_CA_CERTS: options.caPath } : {}), NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  const output: string[] = []
  const keep = (chunk: unknown) => {
    output.push(String(chunk))
    if (process.env.BEACON_PEER_CONSOLE) process.stderr.write(String(chunk))
  }
  child.stdout?.on('data', keep)
  child.stderr?.on('data', keep)
  const started = Date.now()
  const events: PeerEvent[] = []
  const uncaught: string[] = []
  const refused: { host: string; port?: number }[] = []
  const http: HttpRecord[] = []
  const results = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; command: string }>()
  const operations = new Map<number, (outcome: Outcome) => void>()
  const finished = new Map<number, Outcome>()
  const watchers = new Set<() => void>()
  let nextId = 1
  let exited = false
  let stopping = false
  let death: string | undefined
  let ready: () => void = () => undefined
  let failed: (error: Error) => void = () => undefined
  const isReady = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject })

  child.on('message', (raw: unknown) => {
    const message = raw as { type: string; id?: number; result?: unknown; error?: PeerError; name?: string; data?: unknown; operation?: number; text?: string; host?: string; port?: number; record?: HttpRecord }
    if (message.type === 'ready') ready()
    else if (message.type === 'uncaught' && message.text) uncaught.push(message.text)
    else if (message.type === 'http' && message.record) http.push(message.record)
    else if (message.type === 'refused' && message.host) refused.push({ host: message.host, ...(message.port === undefined || message.port === null ? {} : { port: message.port }) })
    else if (message.type === 'result' && message.id !== undefined) {
      const pending = results.get(message.id)
      results.delete(message.id)
      if (message.error) pending?.reject(new PeerCommandError(pending.command, message.error))
      else pending?.resolve(message.result)
    } else if (message.type === 'event' && message.name) {
      events.push({ name: message.name, data: message.data, at: Date.now() - started })
      for (const watcher of [...watchers]) watcher()
    } else if (message.type === 'op' && message.operation !== undefined) {
      const outcome: Outcome = message.error ? { error: message.error } : { result: message.result }
      const settle = operations.get(message.operation)
      if (settle) settle(outcome)
      else finished.set(message.operation, outcome)
    }
  })
  child.on('exit', (code, signal) => {
    exited = true
    if (!stopping) death = signal ? 'was ended by ' + signal : 'exited with code ' + code
    const error = new Error('Peer exited with code ' + code + ': ' + output.join('').slice(-2000))
    failed(error)
    for (const pending of results.values()) pending.reject(error)
    results.clear()
  })
  const kill = async () => {
    if (exited) return
    stopping = true
    await new Promise<void>(resolve => {
      child.once('exit', () => resolve())
      child.kill('SIGKILL')
    })
  }
  options.onFork?.(kill)
  await isReady

  const command = (name: string, args: Record<string, unknown> = {}, timeoutMs = 60_000) =>
    new Promise<any>((resolve, reject) => {
      if (exited) { reject(new Error('Peer has exited')); return }
      const id = nextId++
      const timer = setTimeout(() => {
        results.delete(id)
        reject(new Error('Peer command timed out after ' + timeoutMs + ' ms: ' + name))
      }, timeoutMs)
      results.set(id, {
        command: name,
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) }
      })
      child.send({ id, command: name, args })
    })

  return {
    role: options.role,
    events,
    uncaught,
    refused,
    http,
    died: () => death,
    mark: () => events.length,
    command,
    call: (method, ...args) => command('call', { method, args }),
    async background(method, ...args) {
      const { operation } = await command('call', { method, args, background: true }) as { operation: number }
      const done = new Promise<Outcome>(resolve => {
        const outcome = finished.get(operation)
        if (outcome) resolve(outcome)
        else operations.set(operation, resolve)
      })
      return { done }
    },
    waitFor(name, { where, since = 0, timeoutMs = 30_000 } = {}) {
      return new Promise<any>((resolve, reject) => {
        const find = () => events.slice(since).find(event => event.name === name && (!where || where(event.data)))
        const check = () => {
          const found = find()
          if (!found) return
          clearTimeout(timer)
          watchers.delete(check)
          resolve(found.data)
        }
        const timer = setTimeout(() => {
          watchers.delete(check)
          reject(new Error('No ' + name + ' event from the ' + options.role + ' within ' + timeoutMs + ' ms. Seen: ' +
            events.slice(since).map(event => event.name).join(', ')))
        }, timeoutMs)
        watchers.add(check)
        check()
      })
    },
    count: (name, where, since = 0) => events.slice(since).filter(event => event.name === name && (!where || where(event.data))).length,
    kill
  }
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
