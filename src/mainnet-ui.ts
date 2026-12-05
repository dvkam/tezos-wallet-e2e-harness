import type { NetworkType, SignPayloadResponseOutput } from '@ecadlabs/beacon-types'
import type { DefaultPickerApi } from './beacon-picker-ui.ts'
import { describeError } from './errors.ts'
import type { P2PPairingControl } from './p2p-pairing.ts'
import type { TemplePairingControl } from './temple-pairing.ts'
import { requireAvailable, stateUpdates, type UiApi, type UiState } from './ui-api.ts'

export const mainnetActions = ['permission', 'sign', 'disconnect', 'account', 'connect-temple'] as const
type MainnetAction = typeof mainnetActions[number]
type Operation = Exclude<MainnetAction, 'connect-temple'>

interface ActiveAccount {
  address: string
  publicKey: string | undefined
  network: NetworkType
}

interface SignedChallenge {
  requestedPayload: string
  response: SignPayloadResponseOutput
}

interface MainnetWallet {
  requestPermission(): Promise<ActiveAccount>
  signChallenge(): Promise<SignedChallenge>
  disconnect(): Promise<void>
  activeAccount(): Promise<ActiveAccount | null>
}

type Request = { operation: Operation; sequence: number }
type Completion = Request & (
  | { status: 'passed'; value: ActiveAccount | SignedChallenge | null }
  | { status: 'rejected'; error: ReturnType<typeof describeError> }
)
type MainnetResult = (Completion | (Request & { status: 'pending' })) & {
  history: readonly Completion[]
}

export interface MainnetApi extends UiApi<MainnetAction, MainnetResult> {
  readonly page: 'mainnet'
  readonly defaultPicker?: DefaultPickerApi
}

export function createMainnetApi(
  wallet: MainnetWallet, pairing: TemplePairingControl, p2pPairing?: P2PPairingControl, defaultPicker?: DefaultPickerApi
): MainnetApi {
  let sequence = 0
  let result: MainnetResult | null = null
  const history: Completion[] = []
  const getState = (): UiState<MainnetAction, MainnetResult> => {
    const available = { disabled: false, hidden: false }
    return {
      controls: {
        permission: available, sign: available, disconnect: available, account: available,
        'connect-temple': pairing.getState()
      },
      result,
      p2pPairing: p2pPairing?.getState()
    }
  }
  const updates = stateUpdates(getState)
  pairing.subscribe(updates.publish)
  p2pPairing?.subscribe(updates.publish)

  const operations = {
    permission: () => wallet.requestPermission(),
    sign: () => wallet.signChallenge(),
    disconnect: async () => {
      await wallet.disconnect()
      return wallet.activeAccount()
    },
    account: () => wallet.activeAccount()
  } satisfies Record<Operation, () => Promise<unknown>>

  return {
    page: 'mainnet',
    defaultPicker,
    actions: mainnetActions,
    getState,
    subscribe: updates.subscribe,
    async invoke(action) {
      requireAvailable(action, getState().controls)
      if (action === 'connect-temple') return pairing.connectTemple()
      if (action === 'permission') p2pPairing?.reset()

      const request = { operation: action, sequence: ++sequence }
      result = { ...request, status: 'pending', history: [...history] }
      updates.publish()
      let completion: Completion
      try {
        completion = { ...request, status: 'passed', value: await operations[action]() }
      } catch (error) {
        completion = { ...request, status: 'rejected', error: describeError(error) }
      }
      history.push(completion)
      result = { ...completion, history: [...history] }
      updates.publish()
    }
  }
}
