// Keeps a test process on local infrastructure: TCP connections to anything but loopback are
// refused and recorded. The record shows which public hosts the SDK tried to reach.
import net from 'node:net'

const loopback = new Set(['127.0.0.1', '::1', 'localhost', '[::1]'])

export type BlockedConnection = { host: string; port: number | undefined }

export function installNetGuard(allow: readonly string[] = []) {
  const blocked: BlockedConnection[] = []
  const allowed = new Set([...loopback, ...allow])
  const original = net.Socket.prototype.connect
  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0]
    let host: string | undefined
    let port: number | undefined
    if (first !== null && typeof first === 'object') {
      const options = first as { host?: string; port?: number; path?: string }
      if (options.path) return Reflect.apply(original, this, args) as net.Socket
      host = options.host ?? 'localhost'
      port = options.port === undefined ? undefined : Number(options.port)
    } else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
      port = Number(first)
      host = typeof args[1] === 'string' ? args[1] : 'localhost'
    } else {
      return Reflect.apply(original, this, args) as net.Socket
    }
    if (allowed.has(host)) return Reflect.apply(original, this, args) as net.Socket
    blocked.push({ host, port })
    const error = Object.assign(new Error('connect ECONNREFUSED ' + host + ' (blocked: tests use local infrastructure only)'), {
      code: 'ECONNREFUSED', syscall: 'connect', address: host, port
    })
    process.nextTick(() => this.destroy(error))
    return this
  } as typeof net.Socket.prototype.connect
  return {
    blocked,
    restore() { net.Socket.prototype.connect = original }
  }
}
