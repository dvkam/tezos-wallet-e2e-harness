// A local WalletConnect relay: the irn publish/subscribe JSON-RPC that sign-client speaks, over
// a plain WebSocket. Messages stay end-to-end encrypted between the two sign-clients; the relay
// only routes them by topic, keeps a mailbox for topics nobody listens to yet, and can drop,
// repeat or reorder deliveries on request.
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

type Stored = { topic: string; message: string; publishedAt: number; tag: number; digest: string }
type Client = { socket: Duplex; subscriptions: Map<string, string>; send(text: string): void; alive: boolean; unacknowledged: Map<number, Stored> }

/**
 * `deliver` and `acknowledged` are the relay's own records of an irn_subscription and the client's
 * answer to it. `message` is a digest of the encrypted message: it ties an irn_publish to each
 * of its deliveries. `clients` is the number of clients one delivery went to.
 */
export type WcRelayRecord = { at: number; method: string; topic?: string; tag?: number; clients?: number; message?: string }

export type WcRelay = {
  url: string
  log: WcRelayRecord[]
  /** Deliver every published message this many extra times. */
  duplicates: number
  /** Answer irn_publish this much later than the message is delivered, as a slow relay can. */
  publishAckDelayMs: number
  /** Deliver messages with this tag after a delay, for a peer that takes its time to answer. */
  delayedTag: { tag: number; ms: number } | undefined
  /** Hold published messages until release() is called. The publisher still gets its confirmation. */
  hold(): void
  /** How many published messages are being held. */
  heldCount(): number
  release(order?: 'sent' | 'reversed'): void
  /** Cut every connection. With stayDown, refuse new ones until restore() is called. */
  drop(stayDown?: boolean): void
  restore(): void
  connections(): number
  close(): Promise<void>
}

function frame(opcode: number, payload: Buffer) {
  const length = payload.length
  const header = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(length)); return size })()])
  return Buffer.concat([header, payload])
}

export async function startWcRelay(): Promise<WcRelay> {
  const clients = new Set<Client>()
  const mailbox = new Map<string, Stored[]>()
  const log: WcRelayRecord[] = []
  const started = Date.now()
  let held: { stored: Stored; from: Client }[] | undefined
  const timers = new Set<NodeJS.Timeout>()
  const later = (action: () => void, ms: number) => {
    const timer = setTimeout(() => { timers.delete(timer); action() }, ms)
    timers.add(timer)
  }
  let down = false
  let nextRequest = 1

  const deliver = (stored: Stored, except?: Client) => {
    let delivered = 0
    for (const client of clients) {
      const id = client.subscriptions.get(stored.topic)
      if (!id || client === except || client.socket.destroyed) continue
      delivered++
      const request = Date.now() * 1000 + (nextRequest++ % 1000)
      client.unacknowledged.set(request, stored)
      client.send(JSON.stringify({
        id: request, jsonrpc: '2.0', method: 'irn_subscription',
        params: { id, data: { topic: stored.topic, message: stored.message, publishedAt: stored.publishedAt, tag: stored.tag } }
      }))
    }
    log.push({ at: Date.now() - started, method: 'deliver', topic: stored.topic, tag: stored.tag, clients: delivered, message: stored.digest })
    if (delivered === 0) mailbox.set(stored.topic, [...(mailbox.get(stored.topic) ?? []), stored])
  }

  const relay: WcRelay = {
    url: '',
    log,
    duplicates: 0,
    publishAckDelayMs: 0,
    delayedTag: undefined,
    hold() { held = [] },
    heldCount: () => held?.length ?? 0,
    release(order = 'sent') {
      const messages = held ?? []
      held = undefined
      for (const { stored, from } of order === 'reversed' ? [...messages].reverse() : messages) deliver(stored, from)
    },
    drop(stayDown = false) {
      down = stayDown
      for (const client of clients) client.socket.destroy()
      clients.clear()
    },
    restore() { down = false },
    connections: () => clients.size,
    close: () => new Promise<void>(resolve => {
      clearInterval(heartbeat)
      for (const timer of timers) clearTimeout(timer)
      for (const client of clients) client.socket.destroy()
      server.close(() => resolve())
    })
  }

  // sign-client sends its request IDs as decimal strings; echo them back unchanged.
  const onRequest = (client: Client, request: { id: number | string; method: string; params: Record<string, unknown> }) => {
    const respond = (result: unknown) => client.send(JSON.stringify({ id: request.id, jsonrpc: '2.0', result }))
    const params = request.params ?? {}
    const topic = typeof params.topic === 'string' ? params.topic : undefined
    const digest = request.method === 'irn_publish' ? createHash('sha256').update(String(params.message)).digest('hex').slice(0, 16) : undefined
    log.push({ at: Date.now() - started, method: request.method, ...(topic ? { topic } : {}), ...(typeof params.tag === 'number' ? { tag: params.tag } : {}), ...(digest ? { message: digest } : {}) })
    const subscribe = (name: string) => {
      const id = createHash('sha256').update(name + randomBytes(8).toString('hex')).digest('hex')
      client.subscriptions.set(name, id)
      const waiting = mailbox.get(name) ?? []
      mailbox.delete(name)
      setImmediate(() => { for (const stored of waiting) deliver(stored) })
      return id
    }
    if (request.method === 'irn_subscribe' && topic) respond(subscribe(topic))
    else if (request.method === 'irn_batchSubscribe' && Array.isArray(params.topics)) respond(params.topics.map(name => subscribe(String(name))))
    else if (request.method === 'irn_unsubscribe' && topic) { client.subscriptions.delete(topic); respond(true) }
    else if (request.method === 'irn_publish' && topic) {
      const stored: Stored = { topic, message: String(params.message), publishedAt: Date.now(), tag: Number(params.tag ?? 0), digest: digest! }
      if (relay.publishAckDelayMs > 0) later(() => respond(true), relay.publishAckDelayMs)
      else respond(true)
      if (held) { held.push({ stored, from: client }); return }
      const send = () => { for (let copy = 0; copy <= relay.duplicates; copy++) deliver(stored, client) }
      if (relay.delayedTag?.tag === stored.tag) later(send, relay.delayedTag.ms)
      else send()
    } else if (request.method === 'irn_batchFetchMessages' || request.method === 'irn_fetchMessages') {
      const topics = Array.isArray(params.topics) ? params.topics.map(String) : topic ? [topic] : []
      // The digest is the relay's own bookkeeping, not part of a stored message.
      const messages = topics.flatMap(name => mailbox.get(name) ?? []).map(({ digest: _digest, ...message }) => message)
      for (const name of topics) mailbox.delete(name)
      respond({ messages, hasMore: false })
    } else {
      client.send(JSON.stringify({ id: request.id, jsonrpc: '2.0', error: { code: -32601, message: 'Method not found: ' + request.method } }))
    }
  }

  const server = http.createServer((_request, response) => { response.writeHead(426); response.end('WebSocket only') })
  server.on('upgrade', (request, socket) => {
    const key = request.headers['sec-websocket-key']
    if (down || typeof key !== 'string') { socket.destroy(); return }
    socket.write([
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Accept: ' + createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'), '', ''
    ].join('\r\n'))
    const client: Client = {
      socket,
      subscriptions: new Map(),
      unacknowledged: new Map(),
      alive: true,
      send(text) { if (!socket.destroyed) socket.write(frame(1, Buffer.from(text))) }
    }
    clients.add(client)
    log.push({ at: Date.now() - started, method: 'connect' })
    let buffered = Buffer.alloc(0)
    let fragments: Buffer[] = []
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        if (buffered.length < 2) return
        const first = buffered[0]!
        const second = buffered[1]!
        let length = second & 0x7f
        let offset = 2
        if (length === 126) { if (buffered.length < 4) return; length = buffered.readUInt16BE(2); offset = 4 }
        else if (length === 127) { if (buffered.length < 10) return; length = Number(buffered.readBigUInt64BE(2)); offset = 10 }
        const masked = (second & 0x80) !== 0
        const total = offset + (masked ? 4 : 0) + length
        if (buffered.length < total) return
        const payload = Buffer.from(buffered.subarray(offset + (masked ? 4 : 0), total))
        if (masked) { const mask = buffered.subarray(offset, offset + 4); for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]! }
        buffered = buffered.subarray(total)
        const opcode = first & 0x0f
        if (opcode === 8) { socket.end(frame(8, Buffer.alloc(0))); return }
        if (opcode === 9) { socket.write(frame(10, payload)); continue }
        if (opcode === 10) continue
        fragments.push(payload)
        if ((first & 0x80) === 0) continue
        const text = Buffer.concat(fragments).toString('utf8')
        fragments = []
        let message: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }
        try { message = JSON.parse(text) } catch { continue }
        if (message.method === undefined && client.unacknowledged.has(Number(message.id))) {
          const stored = client.unacknowledged.get(Number(message.id))!
          client.unacknowledged.delete(Number(message.id))
          log.push({ at: Date.now() - started, method: 'acknowledged', topic: stored.topic, tag: stored.tag, message: stored.digest })
          continue
        }
        if (typeof message.method === 'string' && (typeof message.id === 'number' || typeof message.id === 'string')) {
          onRequest(client, message as { id: number | string; method: string; params: Record<string, unknown> })
        }
      }
    })
    // What a closed connection never acknowledged goes back to the mailbox for its next subscriber.
    const gone = () => {
      if (!clients.delete(client)) return
      for (const stored of client.unacknowledged.values()) mailbox.set(stored.topic, [...(mailbox.get(stored.topic) ?? []), stored])
      client.unacknowledged.clear()
    }
    socket.on('close', gone)
    socket.on('error', gone)
  })
  // sign-client in Node ends a connection that sees no ping for 35 seconds.
  const heartbeat = setInterval(() => {
    for (const client of clients) if (!client.socket.destroyed) client.socket.write(frame(9, Buffer.alloc(0)))
  }, 10_000)
  heartbeat.unref()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  relay.url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port
  return relay
}
