import type { AccountInfo } from '@ecadlabs/beacon-types'
import { describeError } from './errors.ts'
import type { P2PPairingControl } from './p2p-pairing.ts'
import { requireAvailable, stateUpdates, type UiApi, type UiState } from './ui-api.ts'

export const desktopTezboxActions = ['permission', 'reject-transfer', 'transfer'] as const
type Action = typeof desktopTezboxActions[number]
type Account = Pick<AccountInfo, 'address' | 'publicKey' | 'network' | 'scopes'>
type Outcome = { action: Action; requestId?: string; responseId?: string } & (
  { status: 'pending' } | { status: 'passed'; value: Account | string } |
  { status: 'rejected'; error: ReturnType<typeof describeError> }
)
export interface DesktopTezboxApi extends UiApi<Action, Outcome> {
  readonly page: 'desktop-tezbox'
}

export function createDesktopTezboxApi(wallet: {
  permission(): Promise<{ id: string; value: Account }>
  transfer(): Promise<{ id: string; value: string }>
}, pairing: P2PPairingControl) {
  let result: Outcome | null = null
  const seen = new Set<string>()
  const getState = (): UiState<Action, Outcome> => ({
    controls: {
      permission: { hidden: false, disabled: result !== null },
      'reject-transfer': { hidden: false, disabled: result?.action !== 'permission' || result.status !== 'passed' },
      transfer: { hidden: false, disabled: result?.action !== 'reject-transfer' || result.status !== 'rejected' ||
        result.error.code !== 'ABORTED_ERROR' || !result.requestId || result.requestId !== result.responseId }
    },
    p2pPairing: pairing.getState(), result
  })
  const updates = stateUpdates(getState)
  pairing.subscribe(updates.publish)
  const api: DesktopTezboxApi = {
    page: 'desktop-tezbox', actions: desktopTezboxActions, getState, subscribe: updates.subscribe,
    async invoke(action) {
      requireAvailable(action, getState().controls)
      result = { action, status: 'pending' }
      updates.publish()
      try {
        const { id, value } = await (action === 'permission' ? wallet.permission() : wallet.transfer())
        result = { action, status: 'passed', value, requestId: result.requestId, responseId: id }
      } catch (error) {
        const responseId = typeof error === 'object' && error && 'id' in error && typeof error.id === 'string' ? error.id : undefined
        result = { action, status: 'rejected', error: describeError(error), requestId: result.requestId, responseId }
      }
      updates.publish()
    }
  }
  return {
    api,
    acknowledge(id: string) {
      if (result?.status !== 'pending' || result.requestId || seen.has(id)) return
      seen.add(id)
      result = { ...result, requestId: id }
      updates.publish()
    }
  }
}
