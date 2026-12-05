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
