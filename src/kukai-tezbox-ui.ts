import type { AccountInfo } from '@ecadlabs/beacon-types'
import { describeError } from './errors.ts'
import type { P2PPairingControl } from './p2p-pairing.ts'
import { requireAvailable, stateUpdates, type UiApi, type UiState } from './ui-api.ts'

export const kukaiTezboxActions = ['permission', 'reject-transfer', 'transfer'] as const
type Action = typeof kukaiTezboxActions[number]
type Account = Pick<AccountInfo, 'address' | 'publicKey' | 'network' | 'scopes'>
type Outcome = { action: Action } & (
  { status: 'pending' } | { status: 'passed'; value: Account | string } |
  { status: 'rejected'; error: ReturnType<typeof describeError> }
)
export interface KukaiTezboxApi extends UiApi<Action, Outcome> {
  readonly page: 'kukai-tezbox'
}

export function createKukaiTezboxApi(wallet: {
  permission(): Promise<Account>
  transfer(): Promise<string>
}, pairing: P2PPairingControl): KukaiTezboxApi {
  let result: Outcome | null = null
  const getState = (): UiState<Action, Outcome> => ({
    controls: {
      permission: { hidden: false, disabled: result !== null },
      'reject-transfer': { hidden: false, disabled: result?.action !== 'permission' || result.status !== 'passed' },
      transfer: { hidden: false, disabled: result?.action !== 'reject-transfer' || result.status !== 'rejected' ||
        result.error.code !== 'ABORTED_ERROR' }
    },
    p2pPairing: pairing.getState(), result
  })
  const updates = stateUpdates(getState)
  pairing.subscribe(updates.publish)
  return {
    page: 'kukai-tezbox', actions: kukaiTezboxActions, getState, subscribe: updates.subscribe,
    async invoke(action) {
      requireAvailable(action, getState().controls)
      result = { action, status: 'pending' }
      updates.publish()
      try {
        result = { action, status: 'passed', value: await (action === 'permission' ? wallet.permission() : wallet.transfer()) }
      } catch (error) {
        result = { action, status: 'rejected', error: describeError(error) }
      }
      updates.publish()
    }
  }
}
