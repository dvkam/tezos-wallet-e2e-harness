import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { rm, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { observeSandboxHealth } from './sandbox-health'
import { verifySignature } from '../lib/oracle.ts'
import { requestPayloads } from '../src/request-payloads.ts'
import { templeRawSignedBytes } from '../lib/temple-raw.ts'
import { captureFailure, fixture, launchTemple, onboard, templeProfile, traceStep } from './temple-browser'
import { clickUntilClosed } from './confirm-click'

const completion = z.object({
  operation: z.string(), sequence: z.number(), status: z.enum(['pending', 'passed', 'rejected']),
  value: z.unknown().optional(), error: z.object({ name: z.string(), message: z.string(), code: z.string().optional() }).optional(),
  errorShape: z.unknown().optional()
})
const signed = z.object({ requestedPayload: z.string(), response: z.object({ signature: z.string(), signingType: z.unknown().optional() }) })
type Observation = {
  request: string; status: 'passed' | 'rejected' | 'not-reached'
  error?: { name: string; code?: string }; signingType?: unknown; signature?: string; signatureVerified?: boolean; templeRewrapVerified?: boolean; broadcastHash?: string; errorShape?: unknown
}

test('Temple handles raw and operation signing and a rejected operation request', async ({}, info) => {
  const appOrigin = process.env.TEMPLE_APP_ORIGIN
  if (!appOrigin) throw new Error('Run this spec through its npm command or its Playwright config')
  const profile = await templeProfile()
  let context: BrowserContext | undefined
  let tracing = false
  let health: ReturnType<typeof observeSandboxHealth> | undefined
  const observations: Observation[] = []
  const evidence: Record<string, unknown> = { workflow: 'failed', observations }
  try {
    context = await launchTemple(profile)
    evidence.browserVersion = context.browser()?.version()
    const running = context
    await test.step('Import the public test account', async () => { await onboard(running) })
    // Never trace the seed or password form.
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false })
    tracing = true
    const worker = context.serviceWorkers()[0]
    if (!worker) throw new Error('Temple extension worker is missing')
    const extensionId = new URL(worker.url()).hostname
    health = observeSandboxHealth(context, appOrigin, 'chrome-extension://' + extensionId)
    const app = await context.newPage()
    await app.goto(appOrigin + '/requests.html?picker=custom&extensionId=' + extensionId)
    await expect(app.locator('#result')).toHaveAttribute('data-ready', 'true')

    let sequence = 0
    async function settled(operation: string) {
      const expected = ++sequence
      await expect.poll(async () => {
        const parsed = completion.safeParse(JSON.parse(await app.locator('#result').innerText() || 'null'))
        return parsed.success && parsed.data.sequence === expected && parsed.data.status !== 'pending' ? parsed.data.operation : null
      }, { timeout: 60_000 }).toBe(operation)
      return completion.extend({ status: z.enum(['passed', 'rejected']) }).parse(JSON.parse(await app.locator('#result').innerText()))
    }
    async function withConfirmation(id: string, button: string, before?: (page: Page) => Promise<void>) {
      const popup = running.waitForEvent('page', { predicate: page => page.url().includes('/confirm.html') })
      const [confirmation] = await Promise.all([popup, app.locator('#' + id).click()])
      await expect(confirmation.locator('body')).toContainText('Temple request types', { timeout: 30_000 })
      if (before) await before(confirmation)
      await clickUntilClosed(confirmation, button)
      return settled(id)
    }

    await traceStep(running, 'Approve permission', async () => {
      const popup = running.waitForEvent('page', { predicate: page => page.url().includes('/confirm.html') })
      await app.locator('#permission').click()
      await app.getByRole('button', { name: 'Connect installed Temple' }).click()
      const confirmation = await popup
      await clickUntilClosed(confirmation, 'ConfirmPage/ConnectAction/ConnectButton')
      const result = await settled('permission')
      expect(result.status).toBe('passed')
      expect(result.value).toEqual({ address: fixture.address, network: 'mainnet' })
    })

    for (const [id, payload, signingType] of [
      ['sign-raw', requestPayloads.raw, 'raw'],
      ['sign-operation', requestPayloads.operation, 'operation']
    ] as const) {
      await traceStep(running, 'Approve ' + signingType + ' signing and verify the exact bytes', async () => {
        const observation: Observation = { request: id, status: 'not-reached' }
        observations.push(observation)
        const result = await withConfirmation(id, 'ConfirmPage/SignAction/SignButton')
        observation.status = result.status
        if (result.error) observation.error = { name: result.error.name, ...(result.error.code ? { code: result.error.code } : {}) }
        expect(result.status).toBe('passed')
        const value = signed.parse(result.value)
        observation.signingType = value.response.signingType ?? null
        observation.signature = value.response.signature
        observation.signatureVerified = verifySignature(payload, fixture.publicKey, value.response.signature)
        // A signature over other bytes is a signing-contract finding; keep going so later requests are still measured.
        if (!observation.signatureVerified && signingType === 'raw') {
          observation.templeRewrapVerified = verifySignature(templeRawSignedBytes(payload), fixture.publicKey, value.response.signature)
        }
        expect(value.requestedPayload).toBe(payload)
        expect(observation.signatureVerified || observation.templeRewrapVerified).toBe(true)
      })
    }

    await traceStep(running, 'Reject an operation request without broadcasting', async () => {
      const observation: Observation = { request: 'operation-rejected', status: 'not-reached' }
      observations.push(observation)
      const result = await withConfirmation('operation', 'ConfirmPage/ConfirmOperationsAction/RejectButton', async confirmation => {
        await expect(confirmation.getByTestId('ConfirmPage/ConfirmOperationsAction/RejectButton')).toBeVisible({ timeout: 30_000 })
        evidence.operationBanner = await confirmation.getByTestId('Operations Banner/Error Text').textContent({ timeout: 2000 }).catch(() => null)
      })
      observation.status = result.status
      if (result.error) observation.error = { name: result.error.name, ...(result.error.code ? { code: result.error.code } : {}) }
      observation.errorShape = result.errorShape
      const hash = z.object({ broadcastHash: z.string() }).safeParse(result.value)
      if (hash.success) observation.broadcastHash = hash.data.broadcastHash
      expect(observation.broadcastHash).toBeUndefined()
      expect(result.status).toBe('rejected')
      expect(result.error?.code).toBe('ABORTED_ERROR')
    })

    await traceStep(running, 'Keep the account after the rejection', async () => {
      await app.locator('#account').click()
      expect((await settled('account')).value).toEqual({ address: fixture.address, network: 'mainnet' })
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
        await writeFile(info.outputPath('requests.json'), JSON.stringify(evidence, null, 2) + '\n')
      }
    }
  }
})
