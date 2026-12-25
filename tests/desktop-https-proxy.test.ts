import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { desktopTezboxRpc, tezboxTlsHost } from '../lib/desktop-tezbox.ts'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'
import { createTezboxProxy } from '../e2e/tezbox.ts'
import { startTezboxHttpsProxy } from '../e2e/desktop/https-proxy.ts'
import { createTezboxIndexer } from '../e2e/desktop/tezbox-indexer.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'

for (const wallet of desktopWalletNames) test(wallet + ' HTTPS requires its run CA, proxies only its own Tezbox path and gates injection', async () => {
  const other = desktopWalletNames.find(name => name !== wallet)
  // The URL typed into the wallet's network form is HTTPS on the default port, with no port in it.
  const rpc = new URL(desktopTezboxRpc(wallet))
  assert.deepEqual([rpc.protocol, rpc.hostname, rpc.port, rpc.pathname], ['https:', tezboxTlsHost, '', '/' + wallet])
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
    const tls = await startTezboxHttpsProxy(wallet, root, 'http://127.0.0.1:' + await listen(proxy), indexer)
    try {
      // The proxy takes whatever free port the system gives it. That is never a privileged port.
      assert.ok(tls.port >= 1024 && tls.port <= 65535, 'unprivileged proxy port, got ' + tls.port)
      assert.equal(tls.host, tezboxTlsHost)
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
      assert.deepEqual(await get('/indexer/v1/contracts/count?kind=smart_contract'), [200, '0'])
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

test('the wallet reaches the proxy through a resolver rule that carries the port, with certificate checks on', async () => {
  const sources = Object.fromEntries(await Promise.all(
    ['driver.ts', 'https-proxy.ts', 'tezbox-transfer.ts', 'lifecycle.ts', 'profiles.ts', '../adapters/desktop-adapter.ts'].map(async name =>
      [name, await readFile(new URL('../e2e/desktop/' + name, import.meta.url), 'utf8')] as const)))
  const driver = sources['driver.ts']!
  assert.match(driver, /'--host-resolver-rules=MAP ' \+ tls\.host \+ ' 127\.0\.0\.1:' \+ tls\.port/)
  assert.match(driver, /tls\.port < 1024/)
  // The run CA is added to a profile-local NSS store. Nothing turns verification off or accepts another certificate.
  assert.match(driver, /certutil', \['-A', '-d', nss, '-n', 'Tezbox run CA', '-t', 'C,,', '-i', tls\.ca\]/)
  const disabled = /ignore-certificate-errors|allow-insecure-localhost|allow-running-insecure-content|disable-web-security|setCertificateVerifyProc|['"]certificate-error['"]|NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized|ignoreHTTPSErrors|--ignore-urlfetcher-cert-requests/
  for (const [name, source] of Object.entries(sources)) assert.doesNotMatch(source, disabled, name)
  // Nothing in the desktop wallet path asks for a privileged port or for authbind.
  for (const [name, source] of Object.entries(sources)) assert.doesNotMatch(source, /authbind|listen\(443|:443\b/, name)
})

test('the Tezbox indexer reports an operation from the chain, with its own status, and an empty list before that', async () => {
  const applied = 'o' + 'a'.repeat(50), failed = 'o' + 'b'.repeat(50), source = sandboxChain.recipient
  const result = (kind: string, status: string) => ({ kind, source, metadata: { operation_result: { status } } })
  const blocks: Record<string, unknown> = { 2: [], 3: [{ hash: applied, contents: [result('reveal', 'applied'), result('transaction', 'applied')] }],
    4: [{ hash: failed, contents: [result('transaction', 'failed')] }] }
  let head = 2
  const indexer = createTezboxIndexer(async path => {
    if (path === '/chains/main/blocks/head/header') return { level: head }
    const level = /^\/chains\/main\/blocks\/(\d+)\/operations\/3$/.exec(path)?.[1]
    if (!level || !blocks[level]) throw new Error('Unexpected read of ' + path)
    return blocks[level]
  }, source)
  const get = (hash: string) => indexer(new URL('https://' + tezboxTlsHost + '/indexer/v1/operations/' + hash))
  assert.deepEqual(await get(applied), [])
  head = 4
  const entry = { hash: applied, level: 3, sender: { address: source }, status: 'applied' }
  assert.deepEqual(await get(applied), [{ type: 'reveal', ...entry }, { type: 'transaction', ...entry }])
  assert.deepEqual(await get(failed), [{ ...entry, type: 'transaction', hash: failed, level: 4, status: 'failed' }])
  assert.deepEqual(await get('o' + 'c'.repeat(50)), [])
  assert.equal(await get('not-a-hash'), undefined)
  // A block that cannot be read is an error. An empty list would tell the wallet that the chain does not hold the operation.
  delete blocks[4]
  await assert.rejects(get(applied), /Unexpected read of \/chains\/main\/blocks\/4\/operations\/3/)
})
