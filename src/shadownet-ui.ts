import type { Network } from '@ecadlabs/beacon-types'
import { shadownet } from '../lib/shadownet.ts'
import { describeError } from './errors.ts'
import type { TemplePairingControl } from './temple-pairing.ts'
import { requireAvailable, stateUpdates, type UiApi, type UiState } from './ui-api.ts'

export const shadownetActions = ['permission', 'connect-temple'] as const
type ShadownetAction = typeof shadownetActions[number]

interface ShadownetWallet {
  getChainId(): Promise<string>
  getGenesis(): Promise<string>
  requestPermissions(): Promise<void>
  activeAccount(): Promise<{ network: Network } | null | undefined>
  getAddress(): Promise<string>
}

type ShadownetResult =
  | { status: 'passed'; address: string; network: Network }
  | { status: 'rejected'; error: ReturnType<typeof describeError> }

export interface ShadownetApi extends UiApi<ShadownetAction, ShadownetResult> {
  readonly page: 'shadownet'
}

export function createShadownetApi(wallet: ShadownetWallet, pairing: TemplePairingControl): ShadownetApi {
  let permissionRequested = false
  let result: ShadownetResult | null = null
  const getState = (): UiState<ShadownetAction, ShadownetResult> => ({
    controls: {
      permission: { hidden: false, disabled: permissionRequested },
      'connect-temple': pairing.getState()
    },
    result
  })
  const updates = stateUpdates(getState)
  pairing.subscribe(updates.publish)

  return {
    page: 'shadownet',
    actions: shadownetActions,
    getState,
    subscribe: updates.subscribe,
    async invoke(action) {
      requireAvailable(action, getState().controls)
      if (action === 'connect-temple') return pairing.connectTemple()

      permissionRequested = true
      updates.publish()
      try {
        if (await wallet.getChainId() !== shadownet.id ||
            await wallet.getGenesis() !== shadownet.genesis) throw new Error('Unexpected dApp chain identity')
        await wallet.requestPermissions()
        const account = await wallet.activeAccount()
        if (!account) throw new Error('Permission returned without an account')
        result = { status: 'passed', address: await wallet.getAddress(), network: account.network }
      } catch (error: unknown) {
        result = { status: 'rejected', error: describeError(error) }
      }
      updates.publish()
    }
  }
}
