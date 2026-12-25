import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:https'
import path from 'node:path'
import { promisify } from 'node:util'
import { tezboxTlsHost, tezboxTlsPort } from '../../lib/desktop-tezbox.ts'
import type { DesktopWalletName } from '../../lib/desktop-wallets.ts'

export async function startTezboxHttpsProxy(
  wallet: DesktopWalletName, profileRoot: string, upstreamOrigin: string, port: number = tezboxTlsPort,
  indexer?: (url: URL) => Promise<unknown[] | undefined>
) {
  const upstream = new URL(upstreamOrigin)
  if (upstream.origin !== upstreamOrigin || upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || !upstream.port) {
    throw new Error('Tezbox HTTPS proxy requires a loopback Tezbox upstream')
  }
  const walletPath = new RegExp('^/' + wallet + '(?:/|\\?|$)')
  const directory = await mkdtemp(path.join(profileRoot, 'tezbox-tls-'))
  const ca = path.join(directory, 'ca.pem')
  const openssl = (...args: string[]) => promisify(execFile)('openssl', args, { cwd: directory, timeout: 10_000 })
  let server: ReturnType<typeof createServer> | undefined
  async function close() {
    if (server?.listening) {
      const running = server
      await new Promise<void>((resolve, reject) => {
        running.close(error => error ? reject(error) : resolve())
        running.closeAllConnections()
      })
    }
    await rm(directory, { recursive: true, force: true })
  }
  try {
    await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Tezbox run CA',
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout', 'ca.key', '-out', ca)
    await openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + tezboxTlsHost,
      '-addext', 'subjectAltName=DNS:' + tezboxTlsHost, '-addext', 'extendedKeyUsage=serverAuth',
      '-keyout', 'leaf.key', '-out', 'leaf.csr')
    await openssl('x509', '-req', '-in', 'leaf.csr', '-CA', ca, '-CAkey', 'ca.key', '-CAcreateserial',
      '-days', '1', '-copy_extensions', 'copy', '-out', 'leaf.pem')
    await rm(path.join(directory, 'ca.key'))
    const proxy = server = createServer({
      key: await readFile(path.join(directory, 'leaf.key')),
      cert: await readFile(path.join(directory, 'leaf.pem'))
    }, (incoming, outgoing) => {
      const target = incoming.url ?? ''
      if (indexer && incoming.method === 'GET' && target.startsWith('/indexer/')) {
        outgoing.setHeader('Access-Control-Allow-Origin', 'app://assets')
        outgoing.setHeader('Content-Type', 'application/json')
        void indexer(new URL('https://' + tezboxTlsHost + target)).then(body => {
          if (body === undefined) outgoing.writeHead(404).end()
          else outgoing.writeHead(200).end(JSON.stringify(body))
        }, () => outgoing.writeHead(502).end())
        return
      }
      if (!walletPath.test(target)) {
        outgoing.writeHead(404).end()
        return
      }
      const forward = request({
        hostname: upstream.hostname, port: upstream.port, method: incoming.method, path: target,
        headers: { 'content-type': incoming.headers['content-type'] ?? 'application/json' }
      }, response => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers)
        response.pipe(outgoing)
      })
      forward.setTimeout(12_000, () => forward.destroy())
      forward.on('error', () => {
        if (outgoing.headersSent) outgoing.destroy()
        else outgoing.writeHead(502).end()
      })
      outgoing.on('close', () => forward.destroy())
      incoming.pipe(forward)
    })
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(port, '127.0.0.1', resolve)
    })
    const address = proxy.address()
    if (!address || typeof address === 'string') throw new Error('Tezbox HTTPS proxy has no TCP address')
    return { ca, port: address.port, host: tezboxTlsHost, close }
  } catch (error) {
    await close()
    if (error instanceof Error && 'code' in error && error.code === 'EACCES') {
      throw new Error('Binding 127.0.0.1:443 requires permission. See the desktop wallet Tezbox instructions.', { cause: error })
    }
    throw error
  }
}
