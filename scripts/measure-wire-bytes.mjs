import { chromium } from '@playwright/test'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const host = '127.0.0.1'
const root = fileURLToPath(new URL('../', import.meta.url))
const networkQuery = new URLSearchParams({
  picker: 'custom', extensionId: 'a'.repeat(32), rpc: 'http://127.0.0.1:18999', mode: 'network'
})

async function startPreview() {
  const preview = fork('scripts/temple-preview.mjs', { cwd: root })
  const exited = once(preview, 'exit')
  const signal = AbortSignal.timeout(15_000)
  try {
    const [origin] = await Promise.race([
      once(preview, 'message', { signal }),
      exited.then(([code]) => { throw new Error('Preview exited before listening (' + code + ')') })
    ])
    if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
      throw new Error('Preview did not return a loopback origin')
    }
    return {
      port: Number(new URL(origin).port),
      async close() {
        preview.kill()
        const deadline = setTimeout(() => preview.kill('SIGKILL'), 5000)
        try { await exited } finally { clearTimeout(deadline) }
      }
    }
  } catch (error) {
    preview.kill()
    await exited.catch(() => {})
    throw error
  }
}

async function measure(previewPort, route) {
  let sentBytes = 0
  let receivedBytes = 0
  const connections = new Set()
  const proxy = createServer(browser => {
    const upstream = connect(previewPort, host)
    connections.add(browser)
    connections.add(upstream)
    browser.on('close', () => { connections.delete(browser); upstream.destroy() })
    upstream.on('close', () => { connections.delete(upstream); browser.destroy() })
    browser.on('error', () => upstream.destroy())
    upstream.on('error', () => browser.destroy())
    browser.on('data', bytes => { sentBytes += bytes.length })
    upstream.on('data', bytes => { receivedBytes += bytes.length })
    browser.pipe(upstream).pipe(browser)
  })
  proxy.listen(0, host)
  await once(proxy, 'listening')
  try {
    const origin = 'http://' + host + ':' + proxy.address().port
    const browser = await chromium.launch({ channel: 'chromium' })
    const requests = new Map()
    const requestHeaders = new Map()
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      const cdp = await context.newCDPSession(page)
      cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
        const url = new URL(request.url)
        if (url.origin === origin) {
          requests.set(requestId, { method: request.method, path: url.pathname, target: url.pathname + url.search })
        }
      })
      cdp.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => requestHeaders.set(requestId, headers))
      cdp.on('Network.responseReceived', ({ requestId, response }) => {
        const request = requests.get(requestId)
        if (!request) return
        const headers = new Map(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]))
        Object.assign(request, { status: response.status, encoding: headers.get('content-encoding') ?? 'identity' })
      })
      cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
        const request = requests.get(requestId)
        if (request) request.cdpEncodedReceivedBytes = encodedDataLength
      })
      await cdp.send('Network.enable')
      const response = await page.goto(origin + route)
      if (!response?.ok()) throw new Error('Navigation failed: ' + route)
      await page.locator('#result[data-ready=true]').waitFor({ state: 'attached', timeout: 10_000 })
      await page.waitForLoadState('networkidle')
    } finally {
      await browser.close()
    }
    return {
      path: new URL(route, origin).pathname,
      sentBytes, receivedBytes, totalBytes: sentBytes + receivedBytes,
      requests: [...requests].map(([id, { target, ...request }]) => {
        const headers = requestHeaders.get(id)
        if (headers) {
          const lines = Object.entries(headers).map(([name, value]) => name + ': ' + value)
          request.cdpRequestBytes = Buffer.byteLength([request.method + ' ' + target + ' HTTP/1.1', ...lines, '', ''].join('\r\n'))
          request.acceptEncoding = Object.entries(headers).find(([name]) => name.toLowerCase() === 'accept-encoding')?.[1]
        }
        return request
      }).sort((a, b) => a.path.localeCompare(b.path))
    }
  } finally {
    for (const socket of connections) socket.destroy()
    await new Promise(resolve => proxy.close(resolve))
  }
}

export async function measureWireBytes() {
  const preview = await startPreview()
  try {
    const loads = []
    for (const route of ['/', '/sandbox.html?' + networkQuery, '/shadownet.html?' + networkQuery]) {
      loads.push(await measure(preview.port, route))
    }
    return { scope: 'browser-to-preview TCP payload', loads }
  } finally {
    await preview.close()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await measureWireBytes(), null, 2))
}
