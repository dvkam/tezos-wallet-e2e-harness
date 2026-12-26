import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

// An HTTP proxy in front of the node. It records every request and can answer some of them
// with a fault, so a case can see how the SDK reacts to a slow, failing or redirecting RPC.

export type ProxyRequest = { method: string; path: string; query: string }
export type FaultAction =
  | { kind: 'status'; status: number; headers?: Record<string, string>; body?: string }
  | { kind: 'stall'; ms: number }
  | { kind: 'stall-body'; ms: number }
  | { kind: 'reset' }
  | { kind: 'redirect'; status: 301 | 302 | 307 | 308 }
  | { kind: 'rewrite'; transform: (body: unknown) => unknown }
export type FaultRule = { name: string; match: (request: ProxyRequest) => boolean; times: number; action: FaultAction }
// `at` is when the request arrived at the proxy, in milliseconds since the proxy started. It is
// taken from the proxy's own clock, so it can time what the SDK does between two requests.
export type ProxyLogEntry = { method: string; path: string; shape: string; outcome: string; status: number; forwarded: boolean; at: number }

// Replaces run-specific path parts so two runs produce the same request shapes.
export function pathShape(path: string) {
  return path
    .replace(/\/blocks\/[^/]+/, '/blocks/<block>')
    .replace(/\b(?:tz[1-5]|KT1)[1-9A-HJ-NP-Za-km-z]{33}\b/g, '<address>')
    .replace(/\bexpr[1-9A-HJ-NP-Za-km-z]{50}\b/g, '<expr>')
    .replace(/\/big_maps\/\d+/, '/big_maps/<id>')
    .replace(/\/sapling\/\d+/, '/sapling/<id>')
}

export async function startFaultProxy(upstream: string) {
  const target = new URL(upstream)
  const rules: FaultRule[] = []
  const log: ProxyLogEntry[] = []
  // The name of a fault, once for every request it was applied to. Written when the fault is
  // chosen, so a request that is still stalled counts too.
  const appliedFaults: string[] = []
  let origin = ''
  const sockets = new Set<import('node:net').Socket>()

  function forward(method: string, url: string, body: Buffer) {
    return new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) => {
      const outgoing = httpRequest({
        hostname: target.hostname, port: target.port, method, path: url, agent: false,
        headers: { 'content-type': 'application/json', 'content-length': body.length }
      }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk as Buffer))
        response.on('end', () => resolve({
          status: response.statusCode ?? 502,
          type: String(response.headers['content-type'] ?? 'application/json'),
          body: Buffer.concat(chunks)
        }))
        response.on('error', reject)
      })
      outgoing.setTimeout(60_000, () => outgoing.destroy(new Error('Upstream RPC timed out')))
      outgoing.on('error', reject)
      outgoing.end(body)
    })
  }

  const started = performance.now()

  async function handle(incoming: IncomingMessage, outgoing: ServerResponse) {
    const at = Math.round(performance.now() - started)
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    const method = incoming.method ?? 'GET'
    let url = incoming.url ?? '/'
    const redirected = url.startsWith('/redirected/')
    if (redirected) url = url.slice('/redirected'.length)
    const [path = '/', query = ''] = url.split('?')
    const record = (outcome: string, status: number, forwarded = false) =>
      log.push({ method, path, shape: pathShape(path), outcome, status, forwarded, at })
    const rule = redirected ? undefined : rules.find(candidate => candidate.times > 0 && candidate.match({ method, path, query }))
    if (rule) { rule.times--; appliedFaults.push(rule.name) }
    const action = rule?.action
    if (action?.kind === 'status') {
      record(rule!.name, action.status)
      outgoing.writeHead(action.status, { 'content-type': 'application/json', ...action.headers }).end(action.body ?? '')
      return
    }
    if (action?.kind === 'reset') {
      record(rule!.name, 0)
      incoming.socket.destroy()
      return
    }
    if (action?.kind === 'redirect') {
      record(rule!.name, action.status)
      outgoing.writeHead(action.status, { location: origin + '/redirected' + url }).end()
      return
    }
    if (action?.kind === 'stall') await sleep(action.ms)
    if (outgoing.destroyed || incoming.socket.destroyed) { record((rule?.name ?? 'forward') + ':client-gone', 0); return }
    const answer = await forward(method, url, body)
    let payload = answer.body
    if (action?.kind === 'rewrite') payload = Buffer.from(JSON.stringify(action.transform(JSON.parse(answer.body.toString('utf8')))))
    record(rule?.name ?? (redirected ? 'forward-after-redirect' : 'forward'), answer.status, true)
    outgoing.writeHead(answer.status, { 'content-type': answer.type })
    if (action?.kind === 'stall-body') {
      outgoing.flushHeaders()
      await sleep(action.ms)
    }
    if (!outgoing.destroyed) outgoing.end(payload)
  }

  const server = createServer((incoming, outgoing) => {
    handle(incoming, outgoing).catch(error => {
      log.push({ method: incoming.method ?? '', path: incoming.url ?? '', shape: '', outcome: 'proxy-error: ' + String(error), status: 502, forwarded: false, at: Math.round(performance.now() - started) })
      if (!outgoing.headersSent) outgoing.writeHead(502)
      outgoing.end()
    })
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fault proxy has no TCP address')
  origin = 'http://127.0.0.1:' + address.port
  return {
    origin, log,
    // Applies `action` to the next `times` requests that match.
    fault(name: string, match: FaultRule['match'], action: FaultAction, times = 1) {
      rules.push({ name, match, times, action })
    },
    clearFaults() { rules.length = 0 },
    /** How many requests got a fault, or the fault of that name. A case checks this, so it cannot pass without its fault. */
    applied(name?: string) { return appliedFaults.filter(item => name === undefined || item === name).length },
    // Refuses every request by closing the connection until `resume` is called.
    outage() {
      const rule: FaultRule = { name: 'outage', match: () => true, times: Number.MAX_SAFE_INTEGER, action: { kind: 'reset' } }
      rules.unshift(rule)
      return () => { rule.times = 0 }
    },
    count(predicate: (entry: ProxyLogEntry) => boolean) { return log.filter(predicate).length },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}
export type FaultProxy = Awaited<ReturnType<typeof startFaultProxy>>
