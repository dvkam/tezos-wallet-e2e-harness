import { chromium, expect, test, type BrowserContext, type TestInfo } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { captureFailure, fixture, launchTemple, onboard, templeProfile, traceStep } from './temple-browser'
import { clickUntilClosed } from './confirm-click'
import { driveDefaultPicker } from './default-picker-flow'
import { observeSandboxHealth } from './sandbox-health'

const storeId = 'ookjlbkiijinhpmnjffcofjonbfbgaoc'
const storeUrl = 'https://chromewebstore.google.com/detail/temple-wallet/' + storeId

async function launchStoreChrome(profile: string, executablePath: string) {
  return chromium.launchPersistentContext(profile, {
    executablePath, headless: false, ignoreDefaultArgs: ['--disable-extensions', '--enable-automation']
  })
}

async function provisionStore(context: BrowserContext, info: TestInfo) {
  const store = await context.newPage()
  await store.goto(storeUrl)
  const add = store.getByRole('button', { name: 'Add to Chrome' })
  try {
    await expect(add).toBeEnabled({ timeout: 5000 })
    console.log('Install Temple using Add to Chrome in the visible browser; do not onboard manually.')
    await expect.poll(() => context.serviceWorkers().some(worker => worker.url().startsWith('chrome-extension://' + storeId + '/')),
      { timeout: 120_000, message: 'Wait for manual Chrome Web Store installation' }).toBe(true)
  } catch (error) {
    await store.screenshot({ path: info.outputPath('store-provisioning.png'), timeout: 2000 }).catch(() => {})
    throw error
  } finally {
    await store.close()
  }
}

async function confirmStoreProvenance(profile: string) {
  for (const file of ['Secure Preferences', 'Preferences']) {
    const raw = await readFile(path.join(profile, 'Default', file), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '{}'
      throw error
    })
    const entry = JSON.parse(raw).extensions?.settings?.[storeId]
    if (entry?.from_webstore === true && entry.location === 1) return
  }
  throw new Error('Chrome profile did not record an internal Web Store installation of official Temple')
}

test('Temple pairs through the visible default picker and signs exact bytes', async ({}, info) => {
  const appOrigin = process.env.TEMPLE_APP_ORIGIN
  if (!appOrigin) throw new Error('Run this spec through its npm command')
  const storeChrome = process.env.TEMPLE_STORE_CHROME
  const profile = await templeProfile()
  let context: BrowserContext | undefined
  let tracing = false
  let health: ReturnType<typeof observeSandboxHealth> | undefined
  const evidence: Record<string, unknown> = {
    distribution: storeChrome ? 'store-installed' : 'release-archive-unpacked',
    browserChannel: storeChrome ? 'operator-supplied Chrome binary' : 'playwright-chromium',
    workflow: 'failed'
  }
  try {
    if (storeChrome) {
      if (!path.isAbsolute(storeChrome)) throw new Error('TEMPLE_STORE_CHROME must name an absolute Chrome binary')
      evidence.browserChannel = execFileSync(storeChrome, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim()
    }
    const running = context = storeChrome ? await launchStoreChrome(profile, storeChrome) : await launchTemple(profile)
    evidence.browserVersion = running.browser()?.version()
    if (storeChrome) {
      await test.step('Provision official Temple from the Chrome Web Store', () => provisionStore(running, info))
      await expect.poll(async () => {
        try { await confirmStoreProvenance(profile); return true } catch { return false }
      }, { timeout: 10_000, message: 'Verify Chrome persisted Web Store installation provenance' }).toBe(true)
      evidence.storeProvenanceVerified = true
    }
    const isTempleWorker = (worker: { url(): string }) =>
      new URL(worker.url()).protocol === 'chrome-extension:' && (!storeChrome || new URL(worker.url()).hostname === storeId)
    const worker = running.serviceWorkers().find(isTempleWorker) ??
      await running.waitForEvent('serviceworker', { predicate: isTempleWorker, timeout: 20_000 })
    if (!worker) throw new Error('Temple extension worker is missing')
    const extensionOrigin = 'chrome-extension://' + new URL(worker.url()).hostname
    evidence.extensionId = new URL(worker.url()).hostname
    evidence.extensionVersion = await worker.evaluate(() =>
      (globalThis as unknown as { chrome: { runtime: { getManifest(): { version: string } } } }).chrome.runtime.getManifest().version)
    await test.step('Import the public test account without capturing seed or password', () => onboard(running))
    await running.tracing.start({ screenshots: true, snapshots: true, sources: false })
    tracing = true
    health = observeSandboxHealth(running, appOrigin, extensionOrigin)
    const app = await running.newPage()
    await app.goto(appOrigin + '/')
    evidence.signing = await driveDefaultPicker(app, {
      ...fixture,
      pickerActions: [{ kind: 'select', label: 'Temple' }, { kind: 'select', label: 'Use Extension' }],
      approve(operation, request) {
        return traceStep(running, 'Approve ' + operation + ' through Temple', async () => {
          const [confirmation] = await Promise.all([
            running.waitForEvent('page', { predicate: page => page.url().startsWith(extensionOrigin + '/confirm.html'), timeout: 30_000 }),
            request()
          ])
          await expect(confirmation.locator('body')).toContainText('Temple stable baseline', { timeout: 30_000 })
          const id = operation === 'permission' ? 'ConnectAction/ConnectButton' : 'SignAction/SignButton'
          await clickUntilClosed(confirmation, 'ConfirmPage/' + id)
        })
      }
    })
    evidence.workflow = 'passed'
  } catch (error) {
    if (context && tracing) await captureFailure(context, appOrigin, info)
    throw error
  } finally {
    evidence.health = health?.() ?? null
    try { if (context && tracing) await context.tracing.stop({ path: info.outputPath('trace.zip') }) }
    finally {
      try { await context?.close() }
      finally {
        await rm(profile, { recursive: true, force: true })
        await writeFile(info.outputPath('picker.json'), JSON.stringify(evidence, null, 2) + '\n')
      }
    }
  }
})
