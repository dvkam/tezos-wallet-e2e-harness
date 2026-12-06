import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { tezboxTlsPort, umamiTezboxRpc } from '../lib/umami-tezbox.ts'
import { createTezboxProxy } from '../e2e/tezbox.ts'
import { startUmamiHttpsProxy } from '../e2e/umami/https-proxy.ts'

test('Umami HTTPS requires its run CA, proxies only Tezbox and gates injection', async () => {
  assert.equal(tezboxTlsPort, 443)
  assert.equal(new URL(umamiTezboxRpc).port, '')
  const driver = await readFile(new URL('../e2e/umami/driver.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(driver, /ignore-certificate-errors|allow-insecure-localhost|setCertificateVerifyProc|['"]certificate-error['"]/)
  const root = await mkdtemp(path.join(tmpdir(), 'test-umami-https-'))
  const upstream = createServer((req, res) => res.end(JSON.stringify(req.url)))
  const listen = async (server: typeof upstream) => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return address.port
  }
  const { proxy, calls, allowWalletInjection } = createTezboxProxy(await listen(upstream), 'umami')
  try {
    const tls = await startUmamiHttpsProxy(root, 'http://127.0.0.1:' + await listen(proxy), 0)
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
      await assert.rejects(get('/umami/chains/main/chain_id', 'GET', false), /verify|certificate/i)
      await assert.rejects(get('/umami/chains/main/chain_id', 'GET', true, 'wrong.test'), /hostname/i)
      assert.deepEqual(await get('/umami/chains/main/chain_id?probe=1'), [200, '"/chains/main/chain_id?probe=1"'])
      assert.equal((await get('/dapp/chains/main/chain_id'))[0], 404)
      assert.equal((await get('/umami/injection/operation', 'POST'))[0], 403)
      allowWalletInjection()
      assert.equal((await get('/umami/injection/operation', 'POST'))[0], 200)
      assert.equal((await get('/umami/injection/operation', 'POST'))[0], 403)
      assert.deepEqual(calls.map(({ client, status }) => [client, status]), [
        ['umami', 200], ['umami', 403], ['umami', 200], ['umami', 403]
      ])
    } finally { await tls.close() }
  } finally {
    proxy.close()
    upstream.close()
    await rm(root, { recursive: true, force: true })
  }
})
