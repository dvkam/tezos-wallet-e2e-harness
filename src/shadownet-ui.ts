import type { Network } from '@ecadlabs/beacon-types'
import { shadownet } from '../lib/shadownet.ts'
import type { TransferPlan } from '../lib/bounded-transfer.ts'
import { describeError } from './errors.ts'
import type { TemplePairingControl } from './temple-pairing.ts'
import { requireAvailable, stateUpdates, type UiApi, type UiState } from './ui-api.ts'

export const shadownetActions = ['permission', 'connect-temple', 'transfer'] as const
type ShadownetAction = typeof shadownetActions[number]

interface ShadownetWallet {
  getChainId(): Promise<string>
  getGenesis(): Promise<string>
  requestPermissions(): Promise<void>
  activeAccount(): Promise<{ network: Network } | null | undefined>
  getAddress(): Promise<string>
  sendTransfer?(plan: TransferPlan): Promise<string>
}

type ShadownetResult =
  | { status: 'passed'; address: string; network: Network }
  | { status: 'rejected'; error: ReturnType<typeof describeError>; operation?: 'transfer' }
  | { status: 'passed'; operation: 'transfer'; hash: string }

export interface ShadownetApi extends UiApi<ShadownetAction, ShadownetResult> {
  readonly page: 'shadownet'
}

export function createShadownetApi(wallet: ShadownetWallet, pairing: TemplePairingControl, transfer?: {
  plan: TransferPlan; network: Network; chain: { id: string; genesis: string }
}): ShadownetApi {
  let permissionRequested = false
  let permissionPassed = false
  let transferRequested = false
  let result: ShadownetResult | null = null
  const getState = (): UiState<ShadownetAction, ShadownetResult> => ({
    controls: {
      permission: { hidden: false, disabled: permissionRequested },
      'connect-temple': pairing.getState(),
      transfer: { hidden: !transfer, disabled: !transfer || !permissionPassed || transferRequested }
    },
    result
  })
  const updates = stateUpdates(getState)
  pairing.subscribe(updates.publish)
  async function assertChain() {
    const chain = transfer?.chain ?? shadownet
    if (await wallet.getChainId() !== chain.id ||
        await wallet.getGenesis() !== chain.genesis) throw new Error('Unexpected dApp chain identity')
  }

  return {
    page: 'shadownet',
    actions: shadownetActions,
    getState,
    subscribe: updates.subscribe,
    async invoke(action) {
      requireAvailable(action, getState().controls)
      if (action === 'connect-temple') return pairing.connectTemple()
      if (action === 'transfer') {
        transferRequested = true
        updates.publish()
        try {
          if (!transfer || !wallet.sendTransfer) throw new Error('Transfer is unavailable')
          await assertChain()
          const account = await wallet.activeAccount()
          if (!account || account.network.type !== transfer.network.type ||
              account.network.name !== transfer.network.name || account.network.rpcUrl !== transfer.network.rpcUrl ||
              await wallet.getAddress() !== transfer.plan.source) throw new Error('Active wallet chain or source changed')
          result = { operation: 'transfer', status: 'passed', hash: await wallet.sendTransfer(transfer.plan) }
        } catch (error) {
          result = { operation: 'transfer', status: 'rejected', error: describeError(error) }
        }
        updates.publish()
        return
      }

      permissionRequested = true
      updates.publish()
      try {
        await assertChain()
        await wallet.requestPermissions()
        const account = await wallet.activeAccount()
        if (!account) throw new Error('Permission returned without an account')
        result = { status: 'passed', address: await wallet.getAddress(), network: account.network }
        permissionPassed = true
      } catch (error: unknown) {
        result = { status: 'rejected', error: describeError(error) }
      }
      updates.publish()
    }
  }
}
