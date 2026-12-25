import { test, expect } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { deriveAddress, verifySignature } from '../lib/oracle.ts'
import type { MainnetApi } from '../src/mainnet-ui.ts'
import { templeAdapter, type TempleAdapterSession } from './adapters/temple-adapter.ts'
import { captureFailure, fixture, traceStep } from './temple-browser.ts'
import { createStepRecorder } from './wallet-adapter.ts'

const completion = z.object({
  operation: z.string(),
  sequence: z.number(),
  status: z.enum(['pending', 'passed', 'rejected']),
  value: z.unknown().optional(),
  error: z.object({ name: z.string(), message: z.string(), code: z.string().optional() }).optional()
})
const account = { address: fixture.address, publicKey: fixture.publicKey, network: 'mainnet' as const }

test('Temple stable permission, signing and disconnect', async ({}, info) => {
  const appOrigin = process.env.TEMPLE_APP_ORIGIN
  if (!appOrigin) throw new Error('Run this spec through its npm command or its Playwright config')
  const recorder = createStepRecorder()
  let session: TempleAdapterSession | undefined
  let tracing = false
  const measurements: Record<string, unknown> = {
    wallet: 'temple',
    ...(process.env.WALLET_RUN_ID ? { runId: process.env.WALLET_RUN_ID } : {}),
    attempt: info.repeatEachIndex,
    workflow: 'failed',
    picker: process.env.TEMPLE_PICKER ?? 'custom',
    steps: [],
    stepResults: []
  }

  try {
    session = await templeAdapter.launch({ appOrigin })
    const activeSession = session
    measurements.browserVersion = activeSession.browserVersion
    measurements.extensionId = activeSession.extensionId

    await recorder.run('onboarded public test account', async () => {
      await test.step('Import the dedicated public test account through Temple UI', async () => {
        await activeSession.onboard()
      })
    })

    // Never trace the seed/password form. Only post-onboarding requests are captured.
    await activeSession.context.tracing.start({ screenshots: true, snapshots: true, sources: false })
    tracing = true

    const app = await activeSession.context.newPage()
    const custom = process.env.TEMPLE_PICKER !== 'default'
    await app.goto(appOrigin + '/' + (custom ? '?picker=custom&extensionId=' + activeSession.extensionId : ''))

    const ready = () => app.waitForFunction(() => window.dappApi?.page === 'mainnet')
    const state = () => app.evaluate(() => window.dappApi?.getState())
    const invoke = (action: MainnetApi['actions'][number]) => app.evaluate(action => {
      if (window.dappApi?.page !== 'mainnet') throw new Error('Temple dApp API not available')
      void window.dappApi.invoke(action)
    }, action)

    await ready()
    let sequence = 0

    async function completed(operation: string, status: 'passed' | 'rejected') {
      const expected = ++sequence
      await expect.poll(async () => {
        const parsed = completion.safeParse((await state())?.result)
        return parsed.success ? { operation: parsed.data.operation, sequence: parsed.data.sequence, status: parsed.data.status } : null
      }, { timeout: 30_000 }).toEqual({ operation, sequence: expected, status })
      const result = completion.parse((await state())?.result)
      if (status === 'rejected') {
        expect(result.error?.code).toBe('ABORTED_ERROR')
        expect(result.value).toBeUndefined()
      }
      return result
    }

    async function actWithConfirmation(action: 'permission' | 'sign', approve: boolean, firstPairing = false) {
      const trigger = async () => {
        await invoke(action)
        if (firstPairing) {
          if (custom) {
            await expect.poll(
              () => app.evaluate(() => window.dappApi?.page === 'mainnet' ? window.dappApi.getState().controls['connect-temple'].disabled : true),
              { timeout: 20_000 }
            ).toBe(false)
            await invoke('connect-temple')
          } else {
            for (const pickerAction of [{ kind: 'expand' as const }, { kind: 'select' as const, label: 'Temple Wallet' }]) {
              await expect.poll(
                () => app.evaluate(step => window.dappApi?.page === 'mainnet' && window.dappApi.defaultPicker?.available(step), pickerAction),
                { timeout: 8_000 }
              ).toBe(true)
              await app.evaluate(step => {
                if (window.dappApi?.page !== 'mainnet' || !window.dappApi.defaultPicker) throw new Error('Default picker unavailable')
                window.dappApi.defaultPicker.invoke(step)
              }, pickerAction)
            }
          }
        }
      }
      if (approve) await activeSession.approve(action, { trigger })
      else await activeSession.reject(action, { trigger })
      return completed(action, approve ? 'passed' : 'rejected')
    }

    await recorder.run('permission rejected; account remains absent', async () => {
      await traceStep(activeSession.context, 'Reject permission and leave no active account', async () => {
        await actWithConfirmation('permission', false, true)
        await invoke('account')
        expect((await completed('account', 'passed')).value).toBeNull()
      })
    })

    await recorder.run('permission recovery; exact independent identity', async () => {
      await traceStep(activeSession.context, 'Recover with approved permission and exact expected identity', async () => {
        const permitted = (await actWithConfirmation('permission', true, true)).value
        expect(permitted).toEqual(account)
        measurements.account = permitted
        expect(deriveAddress(fixture.publicKey)).toBe(fixture.address)
      })
    })

    await recorder.run('authorized account survives reload', async () => {
      await traceStep(activeSession.context, 'Prove the authorized account persists before testing cleanup', async () => {
        await app.reload()
        await ready()
        sequence = 0
        await invoke('account')
        expect((await completed('account', 'passed')).value).toEqual(account)
      })
    })

    await recorder.run('signature verified; changed-payload negative control rejected', async () => {
      await traceStep(activeSession.context, 'Approve signing and independently verify the exact challenge', async () => {
        const result = await actWithConfirmation('sign', true)
        const signed = z.object({
          requestedPayload: z.string(),
          response: z.object({ signature: z.string(), signingType: z.unknown().optional() })
        }).parse(result.value)
        expect(signed.requestedPayload).toBe(fixture.payload)
        expect(verifySignature(fixture.payload, fixture.publicKey, signed.response.signature)).toBe(true)
        expect(verifySignature(fixture.payload.slice(0, -2) + '00', fixture.publicKey, signed.response.signature)).toBe(false)
        measurements.signed = signed
        measurements.signingTypeContract = {
          status: signed.response.signingType === 'micheline' ? 'passed' : 'failed',
          expected: 'micheline',
          observed: signed.response.signingType ?? null
        }
        measurements.signature = signed.response.signature
      })
    })

    await recorder.run('signing rejected; account preserved', async () => {
      await traceStep(activeSession.context, 'Reject signing and preserve the authorized account', async () => {
        await actWithConfirmation('sign', false)
        await invoke('account')
        expect((await completed('account', 'passed')).value).toEqual(account)
      })
    })

    await recorder.run('disconnect clears account across reload', async () => {
      await traceStep(activeSession.context, 'Disconnect and prove the account stays absent after reload', async () => {
        await invoke('disconnect')
        expect((await completed('disconnect', 'passed')).value).toBeNull()
        await app.reload()
        await ready()
        sequence = 0
        await invoke('account')
        expect((await completed('account', 'passed')).value).toBeNull()
      })
    })

    measurements.workflow = 'passed'
    await app.screenshot({ path: info.outputPath('consumer.png') })
  } catch (error) {
    // A failure outside a recorded step, such as a launch failure, still names itself.
    measurements.error = String(error).split('\n')[0]
    if (session && tracing) await captureFailure(session.context, appOrigin, info)
    throw error
  } finally {
    measurements.steps = recorder.steps()
    measurements.stepResults = recorder.stepResults()
    measurements.health = session?.health() ?? null
    measurements.externalEndpoints = session?.externalEndpoints() ?? []
    try {
      await writeFile(info.outputPath('measurement.json'), JSON.stringify(measurements, null, 2))
      await info.attach('measurement', { path: info.outputPath('measurement.json'), contentType: 'application/json' })
    } finally {
      try {
        if (session && tracing) await session.context.tracing.stop({ path: info.outputPath('trace.zip') })
      } finally {
        await session?.close()
      }
    }
  }
})
