import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'

const previewScript = fileURLToPath(new URL('../scripts/temple-preview.mjs', import.meta.url))
const sandboxQuery = new URLSearchParams({
  picker: 'custom', extensionId: 'a'.repeat(32), rpc: 'http://127.0.0.1:18999', mode: 'network'
})

test('Beacon uses on-demand picker images and Matrix pairing', async () => {
  const preview = fork(previewScript)
  const exited = once(preview, 'exit')
  try {
    const [origin] = await Promise.race([
      once(preview, 'message', { signal: AbortSignal.timeout(10_000) }),
      exited.then(() => { throw new Error('Temple preview exited before listening') })
    ])
    const browser = await chromium.launch({ channel: 'chromium' })
    try {
      const paths = ['/?picker=custom&extensionId=' + 'a'.repeat(32), '/sandbox.html?' + sandboxQuery, '/']
      for (const path of paths) {
        const context = await browser.newContext()
        try {
          const images = new Map()
          const isImage = url => url.startsWith(origin + '/assets/inline-image-')
          const page = await context.newPage()
          const relayRequests = []
          page.on('request', request => {
            if (/^beacon-node-\d+\.octez\.io$/.test(new URL(request.url()).hostname)) relayRequests.push(request.url())
          })
          page.on('request', request => { if (isImage(request.url())) images.set(request.url(), 0) })
          page.on('response', response => { if (isImage(response.url())) images.set(response.url(), response.status()) })
          await page.goto(origin + path)
          await expect(page.locator('#result')).toHaveAttribute('data-ready', 'true')
          await page.waitForLoadState('networkidle')
          assert.equal(images.size, 0, 'No picker images should load before pairing')
          if (path.startsWith('/?picker=custom')) {
            await page.getByRole('button', { name: 'Request permission' }).click()
            await expect(page.getByRole('button', { name: 'Connect installed Temple' })).toBeEnabled()
            await page.waitForLoadState('networkidle')
            assert.deepEqual(relayRequests, [], 'Preparing Temple extension pairing should not connect to Matrix')
          }
          if (path !== '/') continue

          await page.getByRole('button', { name: 'Request permission' }).click()
          await page.getByText('Show more', { exact: true }).click({ timeout: 15_000 })
          const visible = page.locator('img[src*="/assets/inline-image-"]:visible')
          let displayed
          await expect.poll(async () => {
            displayed = await visible.evaluateAll(elements => elements.map(img => ({
              url: img.currentSrc, decoded: img.complete && img.naturalWidth > 0
            })))
            return displayed.length > 0 && displayed.every(img => img.decoded && images.get(img.url) === 200)
          }, { timeout: 10_000 }).toBe(true)
          console.log('Default picker displayed ' + displayed.length + ' decoded images served with HTTP 200')
        } finally {
          await context.close()
        }
      }
      const p2pContext = await browser.newContext()
      try {
        const p2p = await p2pContext.newPage()
        await p2p.goto(origin + '/?picker=p2p&wallet=kukai')
        await expect(p2p.locator('#result')).toHaveAttribute('data-ready', 'true')
        await p2p.getByRole('button', { name: 'Request permission' }).click()
        const pairing = p2p.locator('#pairing-p2p[data-ready=true]')
        await expect(pairing).toHaveText(/\S/, { timeout: 20_000 })
      } finally {
        await p2pContext.close()
      }
    } finally {
      await browser.close()
    }
  } finally {
    preview.kill()
    await exited
  }
})
