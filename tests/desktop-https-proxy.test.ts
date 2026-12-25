import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { desktopTezboxRpc, tezboxTlsPort } from '../lib/desktop-tezbox.ts'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'
import { createTezboxProxy } from '../e2e/tezbox.ts'
import { startTezboxHttpsProxy } from '../e2e/desktop/https-proxy.ts'
import { createTezboxIndexer } from '../e2e/desktop/tezbox-indexer.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'

for (const wallet of desktopWalletNames) test(wallet + ' HTTPS requires its run CA, proxies only its own Tezbox path and gates injection', async () => {
  const other = desktopWalletNames.find(name => name !== wallet)
  assert.equal(tezboxTlsPort, 443)
  assert.equal(new URL(desktopTezboxRpc(wallet)).port, '')
  assert.equal(new URL(desktopTezboxRpc(wallet)).pathname, '/' + wallet)
  const driver = await readFile(new URL('../e2e/desktop/driver.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(driver, /ignore-certificate-errors|allow-insecure-localhost|setCertificateVerifyProc|['"]certificate-error['"]/)
  const root = await mkdtemp(path.join(tmpdir(), 'test-desktop-https-'))
  const upstream = createServer((req, res) => res.end(JSON.stringify(req.url)))
  const listen = async (server: typeof upstream) => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return address.port
  }
  const { proxy, calls, allowWalletInjection } = createTezboxProxy(await listen(upstream), wallet)
  try {
    const address = sandboxChain.recipient
    const indexerReads: string[] = []
    const indexer = createTezboxIndexer(async (path: string) => {
      indexerReads.push(path)
      if (path.endsWith('/balance')) return '12345'
      return { level_info: { level: 23, cycle: 1 } }
    }, address)
    const tls = await startTezboxHttpsProxy(wallet, root, 'http://127.0.0.1:' + await listen(proxy), 0, indexer)
    try {
      const ca = await readFile(tls.ca)
      const get = (path: string, method = 'GET', trusted = true, servername = tls.host) =>
        new Promise<[number | undefined, string]>((resolve, reject) => {
          const req = request({ path, hostname: '127.0.0.1', port: tls.port, servername, method, ca: trusted ? ca : undefined }, res => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', chunk => { body += chunk })
            res.on('end', () => resolve([res.statusCode, body]))
          })
          req.once('error', reject)
          req.end()
        })
      await assert.rejects(get('/' + wallet + '/chains/main/chain_id', 'GET', false), /verify|certificate/i)
      await assert.rejects(get('/' + wallet + '/chains/main/chain_id', 'GET', true, 'wrong.test'), /hostname/i)
      assert.deepEqual(await get('/' + wallet + '/chains/main/chain_id?probe=1'), [200, '"/chains/main/chain_id?probe=1"'])
      assert.equal((await get('/dapp/chains/main/chain_id'))[0], 404)
      assert.equal((await get('/' + other + '/chains/main/chain_id'))[0], 404)
      assert.equal((await get('/umami/chains/main/chain_id'))[0], 404)
      const [accountStatus, accountBody] = await get('/indexer/v1/accounts?address.in=' + address)
      assert.equal(accountStatus, 200)
      assert.deepEqual(JSON.parse(accountBody), [{
        address, balance: 12345, delegate: null, stakedBalance: 0, unstakedBalance: 0, rollupBonds: 0, smartRollupBonds: 0
      }])
      assert.deepEqual(await get('/indexer/v1/blocks?limit=1'), [200, '[{"level":23,"cycle":1}]'])
      assert.deepEqual(await get('/indexer/v1/tokens/balances'), [200, '[]'])
      assert.equal((await get('/indexer/v1/accounts?address.in=unknown'))[0], 404)
      assert.equal((await get('/indexer/v1/unknown'))[0], 404)
      assert.equal((await get('/indexer/v1/blocks', 'POST'))[0], 404)
      assert.deepEqual(indexerReads, [
        '/chains/main/blocks/head/context/contracts/' + address + '/balance',
        '/chains/main/blocks/head/metadata'
      ])
      const injection = '/' + wallet + '/injection/operation'
      assert.equal((await get(injection, 'POST'))[0], 403)
      allowWalletInjection()
      assert.equal((await get(injection, 'POST'))[0], 200)
      assert.equal((await get(injection, 'POST'))[0], 403)
      assert.deepEqual(calls.map(({ client, status }) => [client, status]), [
        [wallet, 200], [wallet, 403], [wallet, 200], [wallet, 403]
      ])
    } finally { await tls.close() }
  } finally {
    proxy.close()
    upstream.close()
    await rm(root, { recursive: true, force: true })
  }
})
