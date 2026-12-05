import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { test, type TestContext } from 'node:test'
import { createTezboxProxy } from '../e2e/tezbox.ts'
import { verifyRecipientDelta } from '../e2e/tezbox-transfer.ts'

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return address.port
}

test('Tezbox records each refused proxy request with its served status and RPC path', async t => {
  const upstream = await listen(t, createServer((request, response) => {
    if (request.url?.split('?')[0] === '/chains/main/redirect') response.writeHead(302, { location: '/other' }).end()
    else response.writeHead(200).end('"operation"')
  }))
  const { proxy, calls, allowWalletInjection } = createTezboxProxy(upstream)
  const port = await listen(t, proxy)
  const requests = [
    { client: 'temple', method: 'GET', path: '/unknown', status: 404 },
    { client: 'unknown', method: 'GET', path: '/unknown', status: 404 },
    { client: 'dapp', method: 'DELETE', path: '/chains/main/chain_id', status: 403 },
    { client: 'temple', method: 'GET', path: '/chains/main/%3F', status: 403 },
    { client: 'dapp', method: 'POST', path: '/injection/operation', status: 403 },
    { client: 'temple', method: 'POST', path: '/injection/operation', status: 403 },
    { client: 'temple', method: 'GET', path: '/chains/main/redirect', status: 502 },
    { client: 'temple', method: 'POST', path: '/injection/operation', status: 200 },
    { client: 'temple', method: 'POST', path: '/injection/operation', status: 403 }
  ] as const
  for (const { client, method, path, status } of requests) {
    if (status === 200) allowWalletInjection()
    const prefix = client === 'unknown' ? '' : '/' + client
    const response = await fetch('http://127.0.0.1:' + port + prefix + path + '?query=hidden', { method })
    assert.equal(response.status, status)
    await response.text()
  }
  assert.deepEqual(calls, requests)
  assert.throws(allowWalletInjection, /cannot be rearmed/)
})

test('the Kukai gateway only forwards one armed Kukai injection, even on failure', async t => {
  let posts = 0
  const upstream = await listen(t, createServer((_request, response) => {
    posts++
    response.writeHead(500).end()
  }))
  const { proxy, allowWalletInjection } = createTezboxProxy(upstream, 'kukai')
  const port = await listen(t, proxy)
  const walletOrigin = 'http://127.0.0.1:19001'
  const inject = (client: string) => fetch('http://127.0.0.1:' + port + '/' + client + '/injection/operation', {
    method: 'POST', headers: { origin: walletOrigin }
  })
  assert.equal((await inject('kukai')).status, 403)
  allowWalletInjection(walletOrigin)
  assert.equal((await inject('dapp')).status, 403)
  assert.equal((await inject('temple')).status, 404)
  assert.equal((await inject('kukai')).status, 500)
  assert.equal((await inject('kukai')).status, 403)
  assert.throws(allowWalletInjection, /cannot be rearmed/)
  assert.equal(posts, 1)
})

test('a dApp origin cannot consume the wallet injection slot by using the Kukai URL', async t => {
  const upstream = await listen(t, createServer((_request, response) => response.writeHead(200).end()))
  const { proxy, allowWalletInjection } = createTezboxProxy(upstream, 'kukai')
  const port = await listen(t, proxy)
  const walletOrigin = 'http://127.0.0.1:19001'
  const inject = (origin?: string) => fetch('http://127.0.0.1:' + port + '/kukai/injection/operation', {
    method: 'POST', headers: origin ? { origin } : {}
  })
  allowWalletInjection(walletOrigin)
  assert.equal((await inject('http://127.0.0.1:19002')).status, 403)
  assert.equal((await inject()).status, 403)
  assert.equal((await inject(walletOrigin)).status, 200)
})

test('the variant indexer does not report zero-balance, unused implicit addresses as used', async t => {
  const used = 'tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6'
  const unused = 'tz1Miv7gYLsWzqE5WvLsyGjrjwq6p2gtGgn6'
  const revealed = 'tz1XLVciH5JNsDB36NieLzGhKTh4ixpRVKyp'
  const upstream = await listen(t, createServer((request, response) => {
    response.writeHead(200).end(JSON.stringify({
      balance: request.url?.endsWith(used) ? '5' : '0', counter: '2', revealed: request.url?.endsWith(revealed)
    }))
  }))
  const { proxy } = createTezboxProxy(upstream, 'kukai')
  const port = await listen(t, proxy)
  const endpoint = 'http://127.0.0.1:' + port + '/kukai/indexer/accounts/'
  assert.equal(await (await fetch(endpoint + unused)).json(), null)
  assert.deepEqual(await (await fetch(endpoint + used)).json(), { type: 'user', balance: '5', counter: '2' })
  assert.deepEqual(await (await fetch(endpoint + revealed)).json(), { type: 'user', balance: '0', counter: '2' })
  assert.deepEqual(await (await fetch(endpoint + used + '/contracts')).json(), [])
})

test('recipient delta uses the inclusion block and its predecessor even after head moves', async () => {
  const prefix = '/chains/main/blocks/'
  const suffix = '/context/contracts/tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6/balance'
  const calls: string[] = []
  const balances: Record<string, string> = {
    [prefix + '41' + suffix]: '50000000000',
    [prefix + '42' + suffix]: '50000100000',
    [prefix + 'head' + suffix]: '50000300000'
  }
  const rpc = async (path: string) => {
    calls.push(path)
    return balances[path]
  }
  assert.deepEqual(await verifyRecipientDelta(rpc, 42), { recipientBefore: '50000000000', recipientAfter: '50000100000' })
  assert.deepEqual(calls, [prefix + '41' + suffix, prefix + '42' + suffix])
  balances[prefix + '42' + suffix] = '50000100001'
  await assert.rejects(verifyRecipientDelta(rpc, 42), /recipient balance delta does not match/)
})
