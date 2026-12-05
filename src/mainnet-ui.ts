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
  requestPermission(): Promise<ActiveAccount & { responseId?: string }>
  signChallenge(): Promise<SignedChallenge>
  disconnect(): Promise<void>
  activeAccount(): Promise<ActiveAccount | null>
}

export type BeaconCorrelation = { requestId?: string; responseId?: string }
type Request = { operation: Operation; sequence: number; beacon?: BeaconCorrelation }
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
  wallet: MainnetWallet, pairing: TemplePairingControl, p2pPairing?: P2PPairingControl,
  onAcknowledgement?: (receive: (id: string) => void) => void, defaultPicker?: DefaultPickerApi
): MainnetApi {
  let sequence = 0
  let result: MainnetResult | null = null
  const history: Completion[] = []
  const getState = (): UiState<MainnetAction, MainnetResult> => {
    const available = { disabled: Boolean(onAcknowledgement && result?.status === 'pending'), hidden: false }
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
  const acknowledged = new Set<string>()
  onAcknowledgement?.(id => {
    if (result?.status !== 'pending' || !result.beacon || result.beacon.requestId || acknowledged.has(id)) return
    acknowledged.add(id)
    result = { ...result, beacon: { requestId: id } }
    updates.publish()
  })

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
      const correlate = onAcknowledgement && (action === 'permission' || action === 'sign')
      const request = { operation: action, sequence: ++sequence, ...(correlate ? { beacon: {} } : {}) }
      result = { ...request, status: 'pending', history: [...history] }
      if (action === 'permission' && p2pPairing) p2pPairing.reset()
      else updates.publish()
      let completion: Completion
      let responseId: string | undefined
      try {
        let value = await operations[action]()
        if (action === 'permission' && value && 'responseId' in value) {
          const { responseId: id, ...account } = value
          if (typeof id === 'string') responseId = id
          value = account
        } else if (action === 'sign' && value && 'response' in value) {
          responseId = value.response.id
        }
        completion = { ...request, status: 'passed', value }
      } catch (error) {
        if (error && typeof error === 'object' && 'errorType' in error && 'id' in error &&
            typeof error.id === 'string') responseId = error.id
        completion = { ...request, status: 'rejected', error: describeError(error) }
      }
      if (correlate) completion.beacon = { ...result.beacon, responseId }
      history.push(completion)
      result = { ...completion, history: [...history] }
      updates.publish()
    }
  }
}
