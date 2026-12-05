import { expect, type Page } from '@playwright/test'

type Action = 'permission' | 'connect-temple' | 'transfer'

async function invoke(app: Page, action: Action) {
  await expect.poll(() => app.evaluate(action => {
    const api = window.dappApi
    if (api?.page !== 'shadownet') return false
    const { disabled, hidden } = api.getState().controls[action]
    return !disabled && !hidden
  }, action), { message: 'dApp action should be available: ' + action }).toBe(true)
  await app.evaluate(action => {
    const api = window.dappApi
    if (api?.page !== 'shadownet') throw new Error('Shadownet API unavailable')
    void api.invoke(action)
  }, action)
}

async function result(app: Page, action: 'permission' | 'transfer') {
  await app.waitForFunction(action => {
    const api = window.dappApi
    const result = api?.page === 'shadownet' && api.getState().result
    return result && (action === 'transfer' ? 'operation' in result && result.operation === 'transfer' : true)
  }, action, { timeout: 30_000 })
  return app.evaluate(() => {
    const api = window.dappApi
    return api?.page === 'shadownet' ? api.getState().result : null
  })
}

export interface BoundedTransferWallet {
  approvePermission(trigger: () => Promise<void>, attach: () => Promise<void>): Promise<void>
  approveTransfer(trigger: () => Promise<void>, beforeApproval: () => Promise<void>): Promise<void>
}

export async function driveBoundedTransfer(
  app: Page, wallet: BoundedTransferWallet,
  expectedPermission: { address: string; network: { type: 'custom'; name: string; rpcUrl: string } },
  chainObserved: Promise<unknown>, beforeApproval: () => Promise<void>
) {
  await wallet.approvePermission(() => invoke(app, 'permission'), () => invoke(app, 'connect-temple'))
  expect(await result(app, 'permission')).toMatchObject({ status: 'passed', ...expectedPermission })
  await chainObserved
  await wallet.approveTransfer(() => invoke(app, 'transfer'), beforeApproval)
  return result(app, 'transfer')
}
