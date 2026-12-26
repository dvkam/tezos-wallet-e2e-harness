import type { RpcClient } from '@taquito/rpc'
import { contracts } from '../contracts.ts'
import { describeError, outcome, withoutMessage } from '../errors.ts'
import { pathShape, type FaultAction, type FaultProxy, type ProxyRequest } from '../fault-proxy.ts'
import type { CaseContext, ChainCase } from '../harness.ts'
import { optionalExport } from '../sdk.ts'
import { sendApplied, sinkInit, zeroSignature } from './shared.ts'

const headerPath = '/chains/main/blocks/head/header'
const simulationPath = '/chains/main/blocks/head/helpers/scripts/simulate_operation'
const injectionPath = '/injection/operation'
const tracePath = '/chains/main/blocks/head/helpers/scripts/trace_code'
const isPath = (path: string, method?: string) => (request: ProxyRequest) => request.path === path && (!method || request.method === method)
const protocolError = JSON.stringify([{ kind: 'temporary', id: 'proto.024-PsUshuai.contract.balance_too_low' }])
const htmlError = '<html><body>500 Internal Server Error</body></html>'

type HttpBackendClass = new (timeout?: number, options?: object) => object

function client(context: CaseContext, proxy: FaultProxy, timeout?: number, options?: object) {
  const Backend = context.sdk.httpUtils.HttpBackend as unknown as HttpBackendClass
  const backend = timeout === undefined && options === undefined ? undefined : new Backend(timeout ?? 30_000, options)
  return new context.sdk.rpc.RpcClient(proxy.origin, 'main', backend as never)
}

// Runs one read against a proxy that answers the first `times` requests with `action`.
// `arrivals` receives the proxy's own times, in milliseconds, of the requests for `path`.
async function probe(context: CaseContext, action: FaultAction, times: number, call: (rpc: RpcClient) => Promise<unknown>,
  path = headerPath, timeout?: number, options?: object, arrivals?: number[]) {
  const proxy = await context.proxy()
  proxy.fault('fault', isPath(path), action, times)
  const result = await outcome(() => call(client(context, proxy, timeout, options)))
  arrivals?.push(...proxy.log.filter(entry => entry.path === path).map(entry => entry.at))
  // A probe without its fault is a plain request and proves nothing. The proxy counts the requests it faulted.
  const applied = proxy.applied('fault')
  context.check('the proxy applied the fault of the probe: ' + action.kind + ('status' in action ? ' ' + action.status : '') + ' on ' + pathShape(path) + ', ' + times + ' time' + (times === 1 ? '' : 's'),
    applied >= 1 && applied <= times, { applied, times })
  const record = {
    result: !result.thrown ? 'ok' : result.class === 'HttpRequestFailed' ? withoutMessage(result) : result,
    requests: proxy.count(entry => entry.path === path || entry.path === '/redirected' + path),
    forwarded: proxy.count(entry => entry.forwarded)
  }
  await proxy.close()
  return record
}

async function simulationBody(context: CaseContext) {
  const owner = context.accounts.owner!
  return {
    operation: {
      branch: await context.raw.get('/chains/main/blocks/head/hash') as string,
      contents: [{
        kind: 'transaction', source: owner.address, fee: '0', counter: (await context.raw.counter(owner.address) + 1n).toString(),
        gas_limit: '10000', storage_limit: '0', amount: '1', destination: owner.address
      }],
      signature: zeroSignature
    },
    chain_id: await context.raw.chainId()
  }
}

export const rpcCases: ChainCase[] = [
  {
    id: 'rpc.fault.429',
    title: 'HTTP 429 on reads and on a simulation',
    accounts: { owner: { tez: 5 } },
    async run(context) {
      await sendApplied(context, context.accounts.owner!, 'reveal', [], () => context.toolkit(context.accounts.owner).contract.reveal({}))
      const header = (rpc: RpcClient) => rpc.getBlockHeader()
      const tooMany = (retryAfter?: string): FaultAction =>
        ({ kind: 'status', status: 429, body: '"slow down"', ...(retryAfter ? { headers: { 'retry-after': retryAfter } } : {}) })
      const body = await simulationBody(context)
      context.observation.getOnce = await probe(context, tooMany(), 1, header)
      const arrivals: number[] = []
      context.observation.getOnceRetryAfter1 = await probe(context, tooMany('1'), 1, header, headerPath, undefined, undefined, arrivals)
      // The proxy's clock judges the wait: the first request got the 429, and any request after it
      // must not arrive before the second the server asked for has passed. A lane that does not
      // repeat the request has nothing to wait for.
      const waits = arrivals.slice(1).map((at, index) => at - arrivals[index]!)
      context.check('no request is repeated before the Retry-After of one second has passed, by the proxy\'s clock',
        waits.every(wait => wait >= 1000), { requests: arrivals.length, waitsMs: waits })
      context.evidence.retryAfter1WaitsMs = waits
      context.observation.getTwice = await probe(context, tooMany(), 2, header)
      context.observation.getRetryAfter120 = await probe(context, tooMany('120'), 1, header)
      context.observation.postOnce = await probe(context, tooMany(), 1, rpc => rpc.simulateOperation(body as never), simulationPath)
      const direct = await context.raw.get(headerPath) as { level: number }
      context.check('the node itself answers the header read', direct.level > 0)
    }
  },
  {
    id: 'rpc.fault.5xx',
    title: 'HTTP 500 to 504 and a dropped connection, on reads and on a simulation',
    accounts: { owner: { tez: 5 } },
    async run(context) {
      await sendApplied(context, context.accounts.owner!, 'reveal', [], () => context.toolkit(context.accounts.owner).contract.reveal({}))
      const header = (rpc: RpcClient) => rpc.getBlockHeader()
      const status = (code: number, body = '"unavailable"'): FaultAction => ({ kind: 'status', status: code, body })
      const body = await simulationBody(context)
      const observed: Record<string, unknown> = {}
      for (const code of [502, 503, 504]) {
        observed['get' + code + 'Once'] = await probe(context, status(code), 1, header)
        observed['get' + code + 'Twice'] = await probe(context, status(code), 2, header)
      }
      observed.post503Once = await probe(context, status(503), 1, rpc => rpc.simulateOperation(body as never), simulationPath)
      observed.get500ProtocolError = await probe(context, status(500, protocolError), 1, header)
      observed.get500Html = await probe(context, status(500, htmlError), 1, header)
      observed.get500HtmlWithRetryTransient500 = await probe(context, status(500, htmlError), 1, header, headerPath, 30_000, { retryTransient500: true })
      observed.get500ProtocolErrorWithRetryTransient500 = await probe(context, status(500, protocolError), 1, header, headerPath, 30_000, { retryTransient500: true })
      observed.getResetOnce = await probe(context, { kind: 'reset' }, 1, header)
      observed.getResetTwice = await probe(context, { kind: 'reset' }, 2, header)
      observed.get404 = await probe(context, status(404, '"missing"'), 1, header)
      context.observation.faults = observed
      const notFound = observed.get404 as { result: { class?: string; status?: number }; requests: number }
      context.equal('a 404 reaches the caller as HttpResponseError after one request',
        [notFound.result.class, notFound.result.status, notFound.requests], ['HttpResponseError', 404, 1])
    }
  },
  {
    id: 'rpc.fault.retry-options',
    title: 'retryCount and retryBaseMs on HttpBackend',
    async run(context) {
      const header = (rpc: RpcClient) => rpc.getBlockHeader()
      const unavailable: FaultAction = { kind: 'status', status: 503, body: '"unavailable"' }
      context.observation.threeFailuresWithRetryCount3 = await probe(context, unavailable, 3, header, headerPath, 30_000, { retryCount: 3, retryBaseMs: 10 })
      context.observation.oneFailureWithRetryCount0 = await probe(context, unavailable, 1, header, headerPath, 30_000, { retryCount: 0 })
      const Backend = context.sdk.httpUtils.HttpBackend as unknown as HttpBackendClass
      context.observation.negativeRetryCount = await outcome(() => { new Backend(30_000, { retryCount: -1 }); return 'constructed' }, { exactMessage: true })
      context.observation.fractionalRetryBase = await outcome(() => { new Backend(30_000, { retryBaseMs: Number.NaN }); return 'constructed' }, { exactMessage: true })
      context.observation.exportsIsTransientHttp500Body = typeof optionalExport(context.sdk.httpUtils, 'isTransientHttp500Body') === 'function'
      const direct = await context.raw.get(headerPath) as { level: number }
      context.check('the node itself answers the header read', direct.level > 0)
    }
  },
  {
    id: 'rpc.fault.timeout',
    title: 'A response that starts late, and one whose body arrives late',
    // Runs alone: the outcome depends on a 3 second timeout, and a busy machine must not blur it.
    exclusive: true,
    async run(context) {
      const header = (rpc: RpcClient) => rpc.getBlockHeader()
      context.observation.lateHeaders = await probe(context, { kind: 'stall', ms: 9000 }, 1, header, headerPath, 3000)
      context.observation.lateBody = await probe(context, { kind: 'stall-body', ms: 9000 }, 1, header, headerPath, 3000)
      context.observation.withinTimeout = await probe(context, { kind: 'stall', ms: 100 }, 1, header, headerPath, 3000)
      context.check('a response inside the timeout succeeds',
        JSON.stringify(context.observation.withinTimeout) === JSON.stringify({ result: 'ok', requests: 1, forwarded: 1 }), context.observation.withinTimeout)
    }
  },
  {
    id: 'rpc.fault.redirect',
    title: 'Redirects on a read and on a simulation',
    accounts: { owner: { tez: 5 } },
    async run(context) {
      await sendApplied(context, context.accounts.owner!, 'reveal', [], () => context.toolkit(context.accounts.owner).contract.reveal({}))
      const header = (rpc: RpcClient) => rpc.getBlockHeader()
      const body = await simulationBody(context)
      const observed: Record<string, unknown> = {}
      for (const status of [301, 302, 307, 308] as const) {
        observed['get' + status] = await probe(context, { kind: 'redirect', status }, 1, header)
        observed['post' + status] = await probe(context, { kind: 'redirect', status }, 1, rpc => rpc.simulateOperation(body as never), simulationPath)
      }
      context.observation.redirects = observed
      const direct = await context.raw.get(headerPath) as { level: number }
      context.check('the node itself answers the header read', direct.level > 0)
    }
  },
  {
    id: 'rpc.fault.injection',
    title: 'Faults on /injection/operation: one 502, a dropped connection, and a 500',
    accounts: { owner: { tez: 20 }, recipient: { tez: 1 } },
    async run(context) {
      const owner = context.accounts.owner!
      const recipient = context.accounts.recipient!
      await sendApplied(context, owner, 'reveal', [], () => context.toolkit(owner).contract.reveal({}))
      const observed: Record<string, unknown> = {}
      const faults: [string, FaultAction][] = [
        ['badGateway', { kind: 'status', status: 502, body: '"bad gateway"' }],
        ['reset', { kind: 'reset' }],
        ['html500', { kind: 'status', status: 500, body: htmlError }]
      ]
      for (const [label, action] of faults) {
        const proxy = await context.proxy()
        proxy.fault('fault', isPath(injectionPath, 'POST'), action, 1)
        const tezos = context.toolkit(owner, proxy.origin)
        const counter = await context.raw.counter(owner.address)
        const before = await context.raw.balance(recipient.address)
        const start = await context.raw.level()
        let result: unknown
        try {
          const operation = await tezos.contract.transfer({ to: recipient.address, amount: 1 })
          await context.applied(label + ': the transfer', operation, start, ['transaction'])
          result = { thrown: false, applied: true }
        } catch (error) {
          const record = describeError(error)
          result = record.class === 'HttpRequestFailed' ? withoutMessage(record) : record
        }
        await context.raw.waitForLevel(await context.raw.level() + 2)
        const used = await context.raw.counter(owner.address) - counter
        const received = await context.raw.balance(recipient.address) - before
        context.equal(label + ': the proxy applied the fault to one injection request', proxy.applied('fault'), 1)
        context.check(label + ': the chain holds the transfer at most once', used <= 1n && received === used * 1_000_000n, { used, received })
        context.equal(label + ': Taquito reports success exactly when the chain holds the transfer',
          (result as { thrown: boolean }).thrown === false, used === 1n)
        observed[label] = { result, injectionRequests: proxy.count(entry => entry.path === injectionPath), onChain: Number(used) }
        await proxy.close()
      }
      context.observation.injection = observed
    }
  },
  {
    id: 'rpc.trace-code',
    title: 'RpcClient.traceCode against the node',
    async run(context) {
      const rpc = new context.sdk.rpc.RpcClient(context.rpcUrl)
      const traceCode = (rpc as unknown as { traceCode?: (code: object) => Promise<{ storage: unknown; trace: unknown[]; operations: unknown[] }> }).traceCode
      const request = (entrypoint: string, input: unknown) => ({
        script: contracts.sink.code, storage: sinkInit, input, amount: '0', chain_id: '', entrypoint
      })
      const chainId = await context.raw.chainId()
      const good = { ...request('increment', { int: '5' }), chain_id: chainId }
      const bad = { ...request('fail_string', { prim: 'Unit' }), chain_id: chainId }
      const expected = await context.raw.post('/chains/main/blocks/head/helpers/scripts/trace_code', good) as { storage: unknown; trace: unknown[] }
      context.check('node: trace_code returns a trace', expected.trace.length > 0)
      if (typeof traceCode !== 'function') {
        context.observation.supported = false
        context.lacks('rpc.traceCode')
        return
      }
      const traced = await traceCode.call(rpc, good)
      context.equal('Taquito returns the storage the node computed', traced.storage, expected.storage)
      context.equal('Taquito returns the same number of trace steps', traced.trace.length, expected.trace.length)
      const failed = await outcome(() => traceCode.call(rpc, bad))
      context.check('a failing script rejects', failed.thrown)
      context.observation.supported = true
      context.observation.failingScript = failed.thrown ? { class: failed.class, status: failed.status } : failed
      context.observation.runCodeStorageMatches = JSON.stringify((await rpc.runCode(good as never)).storage) === JSON.stringify(expected.storage)
      // trace_code changes nothing on the chain, so a gateway error on it can be asked again.
      // The proxy answers the first request with 503 and counts what follows.
      context.observation.gatewayErrorOnce = await probe(context, { kind: 'status', status: 503, body: '"unavailable"' }, 1,
        viaProxy => traceCode.call(viaProxy, good), tracePath)
    }
  },
  {
    id: 'rpc.constants',
    title: 'Protocol constants as Taquito returns them against the node',
    async run(context) {
      const rpc = new context.sdk.rpc.RpcClient(context.rpcUrl)
      const viaSdk = await rpc.getConstants() as unknown as Record<string, unknown>
      const viaNode = await context.raw.get('/chains/main/blocks/head/context/constants') as Record<string, unknown>
      const different: string[] = []
      const typeOf = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array'
        : typeof value === 'object' && typeof (value as { toFixed?: unknown }).toFixed === 'function' ? 'BigNumber' : typeof value
      const types: Record<string, string> = {}
      for (const [key, value] of Object.entries(viaNode)) {
        const got = viaSdk[key]
        types[key] = typeOf(got)
        const comparable = types[key] === 'BigNumber' ? (got as { toFixed(): string }).toFixed() : got
        if (JSON.stringify(comparable) !== JSON.stringify(value)) different.push(key)
      }
      context.equal('every constant the node returns has the same value in Taquito', different, [])
      context.equal('zk_rollup_enable is a boolean on the node and in Taquito', [typeof viaNode.zk_rollup_enable, typeof viaSdk.zk_rollup_enable], ['boolean', 'boolean'])
      context.observation.types = Object.fromEntries(Object.entries(types).sort())
      const offsets = (rpc as unknown as { getSaplingDiffById(id: string, options?: object, offsets?: object): Promise<unknown> })
      context.observation.saplingOffsetNegative = await outcome(async () => { await offsets.getSaplingDiffById('0', { block: 'head' }, { offsetCommitment: -1 }); return 'ok' })
      context.observation.saplingOffsetTooLarge = await outcome(async () => { await offsets.getSaplingDiffById('0', { block: 'head' }, { offsetNullifier: 4294967296 }); return 'ok' })
      context.observation.supportsSaplingDiffOffsets = (rpc as unknown as { supportsSaplingDiffOffsets?: unknown }).supportsSaplingDiffOffsets ?? null
    }
  }
]
