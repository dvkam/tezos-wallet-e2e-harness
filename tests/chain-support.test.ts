import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { describeError, maskMessage, outcome, PreconditionNotMet, preconditionPrefix } from '../e2e/chain/errors.ts'
import { pathShape, startFaultProxy } from '../e2e/chain/fault-proxy.ts'
import { missingFeatureProblem, requiredFeatures, type Feature } from '../e2e/chain/features.ts'
import { base58Decode, base58Encode, base58Payload, deterministicSecretKey, seededRandom } from '../e2e/chain/keys.ts'
import { stripProtocol, summarizeReceipt } from '../e2e/chain/raw-rpc.ts'

async function upstream(t: TestContext) {
  const seen: string[] = []
  const server = createServer((request, response) => {
    seen.push(request.method + ' ' + request.url)
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: request.url }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { origin: 'http://127.0.0.1:' + address.port, seen }
}

test('keys are the same on every run and Base58Check round-trips without Taquito', () => {
  assert.equal(deterministicSecretKey('case/owner'), deterministicSecretKey('case/owner'))
  assert.notEqual(deterministicSecretKey('case/owner'), deterministicSecretKey('case/other'))
  assert.match(deterministicSecretKey('case/owner', 'secp256k1'), /^spsk/)
  assert.match(deterministicSecretKey('case/owner', 'p256'), /^p2sk/)
  assert.match(deterministicSecretKey('case/owner', 'bls'), /^BLsk/)
  // The well-known zero address.
  assert.equal(base58Encode('tz1', new Uint8Array(20)), 'tz1Ke2h7sDdakHJQh8WX4Z372du1KChsksyU')
  const payload = Uint8Array.from({ length: 20 }, (_value, index) => index)
  const address = base58Encode('KT1', payload)
  assert.deepEqual([...base58Decode('KT1', address)!], [...payload])
  assert.equal(base58Decode('tz1', address), undefined)
  assert.equal(base58Decode('KT1', address.slice(0, -1) + (address.endsWith('a') ? 'b' : 'a')), undefined)
  assert.equal(base58Decode('KT1', 'not base58 !'), undefined)
})

test('the seeded generator replays the same inputs for a seed', () => {
  const first = seededRandom(42)
  const second = seededRandom(42)
  const other = seededRandom(43)
  const draw = (random: ReturnType<typeof seededRandom>) => [random.int(1000), random.natural(12), [...random.bytes(4)].join(), random.pick(['a', 'b', 'c'])]
  const a = draw(first)
  assert.deepEqual(a, draw(second))
  assert.notDeepEqual(a, draw(other))
  for (let index = 0; index < 200; index++) assert.match(first.natural(9), /^(0|[1-9]\d{0,8})$/)
})

test('error records keep class, chain and ids and mask run-specific values', async () => {
  class RpcLike extends Error {
    errors = [{ id: 'proto.024-PsUshuai.contract.balance_too_low' }, { id: 'proto.024-PsUshuai.tez.subtraction_underflow' }]
    status = 500
    constructor() { super('Balance of tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb too low at http://127.0.0.1:20000 (counter 4711)'); this.name = 'RpcLike' }
  }
  const record = describeError(new RpcLike())
  assert.equal(record.class, 'RpcLike')
  assert.deepEqual(record.chain, ['RpcLike', 'Error'])
  assert.deepEqual(record.ids, ['proto.contract.balance_too_low', 'proto.tez.subtraction_underflow'])
  assert.equal(record.status, 500)
  assert.equal(record.message, 'Balance of <hash> too low at <rpc> (counter <n>)')
  assert.equal(describeError(new RpcLike(), { exactMessage: true }).message.includes('4711'), true)
  assert.equal(describeError('plain string').class, 'string')
  assert.equal(maskMessage('hash 0xdeadbeefdeadbeefdeadbeefdeadbeef'), 'hash <hex>')
  assert.equal(maskMessage('Invalid hex string "6c00a1b2c3d4e5f60718293a4bfffunction toString() { [native code] }00"'),
    'Invalid hex string "<hex>unction toString() { [native code] }<n>"')
  assert.deepEqual(await outcome(() => 5), { thrown: false, value: 5 })
  assert.equal(((await outcome(() => { throw new RangeError('x') })) as { class?: string }).class, 'RangeError')
})

test('receipt summaries read status, error ids and internal results from raw receipts', () => {
  assert.equal(stripProtocol('proto.025-PsUshuai.storage_exhausted.operation'), 'proto.storage_exhausted.operation')
  assert.equal(stripProtocol('prefilter.fees_too_low'), 'prefilter.fees_too_low')
  assert.deepEqual(summarizeReceipt({
    hash: 'o', branch: 'B', contents: [
      { kind: 'reveal', metadata: { operation_result: { status: 'backtracked' } } },
      {
        kind: 'transaction', metadata: {
          operation_result: { status: 'failed', errors: [{ id: 'proto.025-PsUshuai.michelson_v1.script_rejected' }] },
          internal_operation_results: [{ kind: 'event', tag: 'note', result: { status: 'skipped' } }]
        }
      },
      { kind: 'transaction' }
    ]
  }), [
    { kind: 'reveal', status: 'backtracked', errors: [], internal: [] },
    { kind: 'transaction', status: 'failed', errors: ['proto.michelson_v1.script_rejected'], internal: [{ kind: 'event', status: 'skipped', tag: 'note' }] },
    { kind: 'transaction', status: null, errors: [], internal: [] }
  ])
})

test('path shapes hide blocks, addresses, big map ids and key hashes', () => {
  assert.equal(pathShape('/chains/main/blocks/BLockHash123/context/contracts/tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb/counter'),
    '/chains/main/blocks/<block>/context/contracts/<address>/counter')
  assert.equal(pathShape('/chains/main/blocks/head~2/context/big_maps/17/exprtZBwZUeYYYfUs9B9Rg2ywHezVHnCCnmF9WsDQVrs582dSK63dC'),
    '/chains/main/blocks/<block>/context/big_maps/<id>/<expr>')
  assert.equal(pathShape('/injection/operation'), '/injection/operation')
})

test('the fault proxy forwards, injects each fault the stated number of times, and logs every request', async t => {
  const node = await upstream(t)
  const proxy = await startFaultProxy(node.origin)
  t.after(() => proxy.close())
  const get = (path: string, init?: RequestInit) => fetch(proxy.origin + path, init)

  assert.deepEqual(await (await get('/chains/main/chain_id')).json(), { path: '/chains/main/chain_id' })

  proxy.fault('busy', request => request.path === '/busy', { kind: 'status', status: 429, headers: { 'retry-after': '1' }, body: '"later"' }, 2)
  const first = await get('/busy')
  assert.deepEqual([first.status, first.headers.get('retry-after'), (await get('/busy')).status, (await get('/busy')).status], [429, '1', 429, 200])

  proxy.fault('moved', request => request.path === '/moved', { kind: 'redirect', status: 307 }, 1)
  const redirected = await get('/moved?x=1', { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } })
  assert.deepEqual(await redirected.json(), { path: '/moved?x=1' })

  proxy.fault('rewritten', request => request.path === '/filter', { kind: 'rewrite', transform: body => ({ ...(body as object), extra: true }) }, 1)
  assert.deepEqual(await (await get('/filter')).json(), { path: '/filter', extra: true })

  proxy.fault('dropped', request => request.path === '/dropped', { kind: 'reset' }, 1)
  await assert.rejects(get('/dropped'))

  const resume = proxy.outage()
  await assert.rejects(get('/chains/main/chain_id'))
  resume()
  assert.equal((await get('/chains/main/chain_id')).status, 200)

  assert.deepEqual(proxy.log.map(entry => entry.outcome), [
    'forward', 'busy', 'busy', 'forward', 'moved', 'forward-after-redirect', 'rewritten', 'dropped', 'outage', 'forward'
  ])
  assert.equal(proxy.count(entry => entry.forwarded), 5)
  assert.deepEqual(node.seen, ['GET /chains/main/chain_id', 'GET /busy', 'POST /moved?x=1', 'GET /filter', 'GET /chains/main/chain_id'])
})

test('the fault proxy can delay a response before its first byte and before its body', async t => {
  const node = await upstream(t)
  const proxy = await startFaultProxy(node.origin)
  t.after(() => proxy.close())
  proxy.fault('late', request => request.path === '/late', { kind: 'stall', ms: 250 }, 1)
  proxy.fault('late-body', request => request.path === '/late-body', { kind: 'stall-body', ms: 250 }, 1)
  let started = Date.now()
  assert.equal((await fetch(proxy.origin + '/late')).status, 200)
  assert.ok(Date.now() - started >= 240)
  started = Date.now()
  const response = await fetch(proxy.origin + '/late-body')
  const headersAfter = Date.now() - started
  await response.text()
  assert.ok(headersAfter < 200, 'headers arrive before the stalled body')
  assert.ok(Date.now() - started >= 240)
})

test('the fault proxy records when each request arrived, by its own clock', async t => {
  const node = await upstream(t)
  const proxy = await startFaultProxy(node.origin)
  t.after(() => proxy.close())
  proxy.fault('busy', request => request.path === '/header', { kind: 'status', status: 429, headers: { 'retry-after': '1' }, body: '"slow down"' }, 1)
  assert.equal(proxy.applied(), 0, 'a fault that no request has met is not applied')
  assert.equal((await fetch(proxy.origin + '/header')).status, 429)
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal((await fetch(proxy.origin + '/header')).status, 200)
  assert.equal((await fetch(proxy.origin + '/other')).status, 200)
  assert.deepEqual([proxy.applied('busy'), proxy.applied('other'), proxy.applied()], [1, 0, 1])
  const [first, second] = proxy.log.filter(entry => entry.path === '/header')
  assert.ok(first && second)
  assert.ok(Number.isInteger(first.at) && first.at >= 0)
  // The second request was sent 250 ms after the answer to the first, so it cannot have arrived earlier.
  assert.ok(second.at - first.at >= 250, 'arrivals ' + first.at + ' and ' + second.at)
  assert.ok(second.at - first.at < 5000)
})

test('each lane pins the features its Taquito must have, and an unlisted lane accepts no missing feature', () => {
  assert.deepEqual(Object.keys(requiredFeatures), ['stable', 'candidate', 'remote'])
  const keyTypes: Feature[] = ['signer.tz1', 'signer.tz2', 'signer.tz3', 'signer.tz4', 'signer.tz5']
  for (const lane of ['stable', 'candidate', 'remote']) {
    for (const feature of keyTypes) assert.equal(missingFeatureProblem(lane, feature), 'the Taquito version of lane ' + lane + ' must have ' + feature)
  }
  // RpcClient.traceCode is on the remote lane only: its absence is the expected state of the two releases.
  assert.equal(missingFeatureProblem('remote', 'rpc.traceCode'), 'the Taquito version of lane remote must have rpc.traceCode')
  assert.equal(missingFeatureProblem('candidate', 'rpc.traceCode'), undefined)
  assert.equal(missingFeatureProblem('stable', 'rpc.traceCode'), undefined)
  assert.match(missingFeatureProblem('historical', 'signer.tz5') ?? '', /^lane historical has no list of required features/)
  assert.match(missingFeatureProblem('nightly', 'rpc.traceCode') ?? '', /has no list of required features/)
})

test('a stalled request counts as faulted before its answer is logged', async t => {
  const node = await upstream(t)
  const proxy = await startFaultProxy(node.origin)
  t.after(() => proxy.close())
  proxy.fault('slow', request => request.path === '/header', { kind: 'stall', ms: 400 }, 1)
  const answer = fetch(proxy.origin + '/header')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual([proxy.applied('slow'), proxy.count(entry => entry.path === '/header')], [1, 0])
  assert.equal((await answer).status, 200)
  assert.equal(proxy.count(entry => entry.path === '/header'), 1)
})

test('a Base58 payload is read whatever its length, and a failed precondition has a fixed mark in the evidence', () => {
  const bytes = new Uint8Array(96).fill(7)
  const oversized = base58Encode('sig', bytes)
  assert.equal(base58Decode('sig', oversized), undefined, 'a generic signature has 64 bytes')
  assert.deepEqual(base58Payload('sig', oversized), bytes)
  assert.equal(base58Payload('edsig', oversized), undefined)
  assert.equal(base58Payload('sig', 'not base58'), undefined)
  assert.deepEqual(base58Decode('Net', base58Encode('Net', new Uint8Array([1, 2, 3, 4]))), new Uint8Array([1, 2, 3, 4]))
  assert.match(base58Encode('Net', new Uint8Array(4)), /^Net/)
  const error = new PreconditionNotMet('two sends missed one block interval')
  assert.equal(describeError(error).class + ': ' + error.message, preconditionPrefix + 'two sends missed one block interval')
})
