// Needs Chromium. Run with: node --test tests/confirm-click.browser.ts
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chromium, type Browser, type Page } from '@playwright/test'
import { clickUntilClosed } from '../e2e/confirm-click.ts'

const reject = 'ConfirmPage/SignAction/RejectButton'
// A dialog holds the page inside the event, so the window always closes before the click call returns.
const scripts = {
  'closed-during-click': "button.addEventListener('click', () => alert('click'))",
  'closed-before-click': "button.addEventListener('mousemove', () => alert('mousemove'), { once: true })",
  // The page clicks its own button and closes. The wallet never got the click of the test.
  'clicks-itself': "button.addEventListener('mousemove', () => { button.click(); alert('mousemove') }, { once: true })",
  'closes-after-click': "button.addEventListener('click', () => fetch('/ack').then(() => window.close()))",
  'stays-open': "button.addEventListener('click', () => { document.title = 'clicked' })"
}
type Mode = keyof typeof scripts

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://fixture')
  if (url.pathname === '/ack') return void response.end('ok')
  response.setHeader('content-type', 'text/html')
  if (url.pathname === '/confirm.html') {
    const mode = url.searchParams.get('mode') as Mode
    return void response.end('<body>Temple stable baseline <button data-testid="' + reject + '" style="margin:80px"><span>Reject</span></button>' +
      '<script>const button = document.querySelector("button");' + scripts[mode] + '</script></body>')
  }
  response.end('<body><button id="open">open</button><script>document.getElementById("open").onclick = () =>' +
    'window.open("/confirm.html" + location.search, "_blank", "popup,width=400,height=300")</script></body>')
})
let browser: Browser
let origin: string

before(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  browser = await chromium.launch({ channel: 'chromium' })
})
after(async () => {
  await browser?.close()
  server.close()
})

async function withConfirmation(mode: Mode, use: (confirmation: Page) => Promise<void>) {
  const context = await browser.newContext()
  context.setDefaultTimeout(3000)
  try {
    const opener = await context.newPage()
    await opener.goto(origin + '/?mode=' + mode)
    const [confirmation] = await Promise.all([context.waitForEvent('page'), opener.click('#open')])
    await confirmation.getByTestId(reject).waitFor()
    // The wallet's part: it closes its window while the page is still inside the event.
    confirmation.on('dialog', () => { void confirmation.close().catch(() => {}) })
    await use(confirmation)
  } finally {
    await context.close()
  }
}

test('reproduction: a plain click-and-wait fails every time the window closes during the click', async () => {
  for (let run = 0; run < 5; run++) {
    await withConfirmation('closed-during-click', async confirmation => {
      await assert.rejects(
        Promise.all([confirmation.waitForEvent('close'), confirmation.getByTestId(reject).click()]),
        /locator\.click: Target page, context or browser has been closed/
      )
    })
  }
})

test('a window that closes during the click passes once the button received the click', async () => {
  for (let run = 0; run < 5; run++) {
    await withConfirmation('closed-during-click', async confirmation => {
      await clickUntilClosed(confirmation, reject)
      assert.equal(confirmation.isClosed(), true)
    })
  }
})

test('a window that closes before the button receives the click still fails', async () => {
  for (let run = 0; run < 5; run++) {
    await withConfirmation('closed-before-click', async confirmation => {
      await assert.rejects(clickUntilClosed(confirmation, reject), /locator\.click: Target page, context or browser has been closed/)
    })
  }
})

test('a click made by the page itself is no proof', async () => {
  await withConfirmation('clicks-itself', async confirmation => {
    await assert.rejects(clickUntilClosed(confirmation, reject), /locator\.click: Target page, context or browser has been closed/)
  })
})

test('a click that leaves the window open fails without a second click', async () => {
  await withConfirmation('stays-open', async confirmation => {
    let clicks = 0
    await confirmation.exposeBinding('countClick', () => { clicks++ })
    await confirmation.evaluate(() => {
      document.addEventListener('click', () => { void (window as unknown as { countClick(): Promise<void> }).countClick() })
    })
    await assert.rejects(clickUntilClosed(confirmation, reject), /Timeout 3000ms exceeded while waiting for event "close"/)
    assert.equal(await confirmation.title(), 'clicked')
    assert.equal(clicks, 1)
  })
})

test('a window that closes after the click completes passes', async () => {
  await withConfirmation('closes-after-click', async confirmation => {
    await clickUntilClosed(confirmation, reject)
    assert.equal(confirmation.isClosed(), true)
  })
})
