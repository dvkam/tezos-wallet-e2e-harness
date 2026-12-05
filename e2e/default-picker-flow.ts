import { expect, type Page } from '@playwright/test'
import type { DefaultPickerApi } from '../src/beacon-picker-ui.ts'
import { z } from 'zod'
import { deriveAddress, verifySignature } from '../lib/oracle.ts'

export interface PickerSigningWallet {
  pickerActions: Parameters<DefaultPickerApi['invoke']>[0][]
  address: string
  publicKey: string
  payload: string
  approve(operation: 'permission' | 'sign', request: () => Promise<void>): Promise<void>
}

export async function driveDefaultPicker(app: Page, wallet: PickerSigningWallet) {
  await app.waitForFunction(() => window.dappApi?.page === 'mainnet' && Boolean(window.dappApi.defaultPicker))
  async function request(operation: 'permission' | 'sign') {
    await wallet.approve(operation, async () => {
      await app.evaluate(action => {
        const api = window.dappApi
        if (api?.page !== 'mainnet') throw new Error('Mainnet API unavailable')
        void api.invoke(action)
      }, operation)
      if (operation === 'permission') {
        for (const action of wallet.pickerActions) {
          await expect.poll(() => app.evaluate(action => {
            const api = window.dappApi
            return api?.page === 'mainnet' && api.defaultPicker?.available(action)
          }, action), { timeout: 8_000, message: 'Beacon picker should show ' + (action.kind === 'select' ? action.label : 'Show more') }).toBe(true)
          await app.evaluate(action => {
            const api = window.dappApi
            if (api?.page !== 'mainnet' || !api.defaultPicker) throw new Error('Default picker unavailable')
            api.defaultPicker.invoke(action)
          }, action)
        }
      }
    })
    await app.waitForFunction(action => {
      const api = window.dappApi
      const result = api?.page === 'mainnet' && api.getState().result
      return result && result.operation === action && result.status !== 'pending'
    }, operation)
    return app.evaluate(() => {
      const api = window.dappApi
      if (api?.page !== 'mainnet') throw new Error('Mainnet API unavailable')
      return api.getState().result
    })
  }

  const permission = await request('permission')
  expect(permission).toMatchObject({ status: 'passed', value: {
    address: wallet.address, publicKey: wallet.publicKey, network: 'mainnet'
  } })
  expect(deriveAddress(wallet.publicKey)).toBe(wallet.address)
  const signed = await request('sign')
  expect(signed?.status).toBe('passed')
  const value = z.object({ value: z.object({
    requestedPayload: z.string(), response: z.object({ signature: z.string(), signingType: z.string().optional() })
  }) }).parse(signed).value
  expect(value.requestedPayload).toBe(wallet.payload)
  const signatureVerified = verifySignature(wallet.payload, wallet.publicKey, value.response.signature)
  const changed = wallet.payload.slice(0, -2) + (wallet.payload.endsWith('00') ? '01' : '00')
  const changedPayloadVerified = verifySignature(changed, wallet.publicKey, value.response.signature)
  expect(signatureVerified).toBe(true)
  expect(changedPayloadVerified).toBe(false)
  return { ...value, signatureVerified, changedPayloadVerified }
}
