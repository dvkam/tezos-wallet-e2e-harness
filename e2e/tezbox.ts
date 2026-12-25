import { execFile } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { desktopWalletNames, type DesktopWalletName } from '../lib/desktop-wallets.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'

const docker = (...args: string[]) => promisify(execFile)('docker', args, { timeout: 30_000 })
const image = 'ghcr.io/tez-capital/tezbox:tezos-v25.2@sha256:02896feb500cd5383bb9985d6812db579aebf13bace2f78a5f97a8866efe3caf'
const chainIdPath = '/chains/main/chain_id'
const genesisPath = '/chains/main/blocks/0/hash'
const injectionPath = '/injection/operation'
const clientPrefix = new RegExp('^/(temple|kukai|' + desktopWalletNames.join('|') + '|dapp)(?=/|\\?|$)')

type RpcCall = {
  client: 'temple' | 'kukai' | DesktopWalletName | 'dapp' | 'unknown'
  method: string
  path: string
  status: number
}

export function createTezboxProxy(upstreamPort: number, wallet: 'temple' | 'kukai' | DesktopWalletName = 'temple') {
  const calls: RpcCall[] = []
  let injection: 'closed' | 'armed' | 'spent' = 'closed'
  let walletOrigin: string | undefined
  const proxy = createServer((incoming, outgoing) => {
    const url = incoming.url ?? ''
    const prefix = clientPrefix.exec(url)?.[0] ?? ''
    const client = prefix === '/' + wallet ? wallet : prefix === '/dapp' ? 'dapp' : 'unknown'
    const rpcPath = url.slice(prefix.length)
    const path = rpcPath.split('?')[0] || '/'
    const method = incoming.method ?? 'GET'
    function refuse(status: number, message?: string) {
      calls.push({ client, method, path, status })
      outgoing.writeHead(status).end(message)
    }
    if (client === 'kukai' && method === 'GET' && path.startsWith('/indexer/')) {
      outgoing.setHeader('Access-Control-Allow-Origin', '*')
      const account = /^\/indexer\/accounts\/(tz1[1-9A-HJ-NP-Za-km-z]{33})(\/(?:contracts|operations))?$/.exec(path)
      const writeJson = (status: number, body: unknown) => {
        calls.push({ client, method, path, status })
        outgoing.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      }
      if (account?.[2] || path === '/indexer/tokens/balances' || path === '/indexer/tokens/transfers') {
        writeJson(200, [])
        return
      }
      if (!account) { refuse(404); return }
      const request = httpRequest({
        hostname: '127.0.0.1', port: upstreamPort,
        path: '/chains/main/blocks/head/context/contracts/' + account[1]
      }, response => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', chunk => { body += chunk })
        response.on('end', () => {
          if (response.statusCode === 404) { writeJson(200, null); return }
          try {
            if (response.statusCode !== 200) throw new Error('Tezbox account RPC failed')
            const { balance, counter, revealed } = z.object({
              balance: z.string().regex(/^\d+$/), counter: z.string().optional(), revealed: z.boolean()
            }).parse(JSON.parse(body))
            const used = BigInt(balance) > 0n || revealed
            writeJson(200, used ? { type: 'user', balance, counter } : null)
          } catch { writeJson(502, null) }
        })
      })
      request.setTimeout(10_000, () => request.destroy())
      request.on('error', () => writeJson(502, null))
      request.end()
      return
    }
    if (client === 'unknown' || !/^\/(?:chains\/[^?]*|injection\/operation)(?:\?.*)?$/.test(rpcPath)) {
      refuse(404)
      return
    }
    outgoing.setHeader('Access-Control-Allow-Origin', '*')
    outgoing.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    outgoing.setHeader('Access-Control-Allow-Headers', 'content-type')
    if (method === 'OPTIONS') {
      outgoing.writeHead(204).end()
      return
    }
    if (path === injectionPath) {
      if (method !== 'POST' || client !== wallet || injection !== 'armed' ||
          (walletOrigin !== undefined && incoming.headers.origin !== walletOrigin)) {
        refuse(403, 'The sandbox allows one approved wallet injection')
        return
      }
      injection = 'spent'
    } else if (!/^\/chains\/[A-Za-z0-9_~/-]+$/.test(path) || !(
      method === 'GET' || (method === 'POST' && /\/helpers\/(scripts\/(run_operation|simulate_operation)|preapply\/operations|forge\/operations)$/.test(path))
    )) {
      refuse(403, 'RPC method or path is outside the sandbox test')
      return
    }
    const forward = httpRequest({
      hostname: '127.0.0.1', port: upstreamPort, method, path: rpcPath,
      headers: { 'content-type': incoming.headers['content-type'] ?? 'application/json' }
    }, response => {
      const status = response.statusCode ?? 502
      if (status >= 300 && status < 400) {
        response.resume()
        refuse(502, 'Tezbox returned an unexpected redirect')
        return
      }
      calls.push({ client, method, path, status })
      outgoing.writeHead(status, { 'Content-Type': response.headers['content-type'] ?? 'application/json' })
      response.pipe(outgoing)
    })
    forward.setTimeout(10_000, () => forward.destroy(new Error('Tezbox RPC timed out')))
    forward.on('error', () => {
      calls.push({ client, method, path, status: 502 })
      if (outgoing.headersSent) outgoing.destroy()
      else outgoing.writeHead(502).end('Tezbox RPC unavailable')
    })
    incoming.on('aborted', () => forward.destroy())
    incoming.pipe(forward)
  })
  return {
    proxy, calls,
    allowWalletInjection(origin?: string) {
      if (injection !== 'closed') throw new Error('The wallet injection gate cannot be rearmed')
      if (wallet === 'kukai' && !origin) throw new Error('Kukai injection requires the wallet origin')
      walletOrigin = origin
      injection = 'armed'
    }
  }
}

export async function startTezbox(options: {
  wallet?: 'kukai' | DesktopWalletName | 'chain'; port?: number; runId?: string; lifetimeSeconds?: number
} = {}) {
  await docker('info', '--format', '{{.ServerVersion}}').catch(error => {
    throw new Error('Start Docker before running the Temple sandbox tests', { cause: error })
  })
  const runId = options.runId ?? process.env.TEMPLE_SANDBOX_RUN_ID
  if (!runId || !/^[0-9a-f-]{36}$/.test(runId)) throw new Error('Run the sandbox through its npm command')
  await docker('image', 'inspect', image).catch(error => {
    throw new Error('Pull the pinned Tezbox image first. See the README.', { cause: error })
  })
  const name = (options.wallet ?? 'temple') + '-e2e-' + runId
  // Tezbox stops itself after this many seconds. The SDK chain suite needs longer than a wallet run.
  const lifetimeSeconds = options.lifetimeSeconds ?? 480
  if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 60 || lifetimeSeconds > 7200) {
    throw new Error('Tezbox lifetime must be 60 to 7200 seconds')
  }
  const label = 'tezos-wallet-e2e.run=' + runId
  let proxy: ReturnType<typeof createTezboxProxy>['proxy'] | undefined
  let container: string | undefined
  async function close() {
    try {
      const server = proxy
      if (server?.listening) await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    } finally {
      const { stdout } = await docker('ps', '-aq', '--filter', 'name=^/' + name + '$', '--filter', 'label=' + label)
      const ownedId = stdout.trim()
      if (ownedId) await docker('rm', '-f', ownedId)
    }
  }
  try {
    const started = await docker('run', '--detach', '--pull=never', '--name', name,
      '--label', label, '--publish', '127.0.0.1::8732', image, '--timeout=' + lifetimeSeconds + 's', 'U')
    const ownedContainer = started.stdout.trim()
    container = ownedContainer
    const mapping = (await docker('port', container, '8732/tcp')).stdout.trim()
    const match = /^127\.0\.0\.1:(\d+)$/.exec(mapping)
    if (!match) throw new Error('Expected a loopback Tezbox port, got ' + mapping)
    const upstreamPort = Number(match[1])
    const base = 'http://127.0.0.1:' + upstreamPort
    async function rpc(path: string) {
      const response = await fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(4000) })
      if (!response.ok) throw new Error('Tezbox RPC ' + response.status + ' at ' + path)
      const body: unknown = await response.json()
      return body
    }
    let readyError: unknown
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      try {
        if (await rpc(chainIdPath) !== sandboxChain.id || await rpc(genesisPath) !== sandboxChain.genesis) {
          throw new Error('Tezbox chain identity does not match the pinned sandbox')
        }
        // Tezbox funds Alice and Bob through block 4, then restarts the node and bakers.
        const head = z.object({ level: z.number().int() }).parse(await rpc('/chains/main/blocks/head/header'))
        if (head.level < 5) throw new Error('Tezbox has not baked a block after its bootstrap restart')
        const balance = await rpc('/chains/main/blocks/head/context/contracts/' + sandboxChain.recipient + '/balance')
        if (balance !== '50000000000') throw new Error('Tezbox bootstrap recipient balance differs from the pinned fixture')
        readyError = undefined
        break
      } catch (error) {
        readyError = error
        await setTimeout(500)
      }
    }
    if (readyError) throw new Error('Tezbox did not start on the pinned chain', { cause: readyError })
    for (const [path, expected] of [[chainIdPath, sandboxChain.id], [genesisPath, sandboxChain.genesis]] as const) {
      const verified = await docker('exec', container, 'octez-client', '--endpoint', 'http://127.0.0.1:8732', 'rpc', 'get', path)
      if (JSON.parse(verified.stdout) !== expected) throw new Error('Container and published RPC disagree at ' + path)
    }
    const { proxy: server, calls, allowWalletInjection } = createTezboxProxy(upstreamPort, options.wallet === 'chain' ? undefined : options.wallet)
    proxy = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port ?? 0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Tezbox proxy has no TCP address')
    const origin = 'http://127.0.0.1:' + address.port
    async function fund(address: string) {
      await docker('exec', ownedContainer, 'octez-client', '--endpoint', 'http://127.0.0.1:8732',
        '--wait', 'none', 'transfer', '5', 'from', 'alice', 'to', address, '--burn-cap', '1')
    }
    // Runs one command in the sandbox container, for example octez-client as an independent oracle.
    async function exec(command: readonly string[], timeout = 60_000) {
      const { stdout } = await promisify(execFile)('docker', ['exec', ownedContainer, ...command],
        { timeout, maxBuffer: 64 * 1024 * 1024 })
      return stdout
    }
    return {
      origin, upstream: base, calls, rpc, close, fund, image, exec, container: name,
      async logs() {
        const { stdout, stderr } = await docker('logs', '--tail', '120', ownedContainer)
        return stdout + stderr
      },
      allowWalletInjection
    }
  } catch (error) {
    if (container) {
      await docker('logs', '--tail', '30', container).then(
        logs => console.error(logs.stdout + logs.stderr),
        cause => console.error('Could not read Tezbox logs:', cause.message)
      )
    }
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Tezbox startup and cleanup failed')
    }
    throw error
  }
}
