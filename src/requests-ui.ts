import type { NetworkType, SignPayloadResponseOutput } from '@ecadlabs/beacon-types'
import { describeError } from './errors.ts'
import { requestPayloads } from './request-payloads.ts'
import type { TemplePairingControl } from './temple-pairing.ts'
import { requireAvailable, stateUpdates, type UiApi, type UiState } from './ui-api.ts'

export const requestsActions = ['permission', 'connect-temple', 'sign-raw', 'sign-operation', 'operation', 'account'] as const
type RequestsAction = typeof requestsActions[number]
type Operation = Exclude<RequestsAction, 'connect-temple'>
type SignKind = 'raw' | 'operation'
type ActiveAccount = { address: string; network: NetworkType }

interface RequestsWallet {
  requestPermissions(): Promise<void>
  activeAccount(): Promise<ActiveAccount | null>
  requestSignature(payload: string, kind: SignKind): Promise<SignPayloadResponseOutput>
  requestOperation(): Promise<string>
}

type RequestValue = ActiveAccount | null |
  { requestedPayload: string; response: SignPayloadResponseOutput } | { broadcastHash: string }
type RequestsResult = { operation: Operation; sequence: number } & (
  | { status: 'pending' }
  | { status: 'passed'; value: RequestValue }
  | { status: 'rejected'; error: ReturnType<typeof describeError>; errorShape: ReturnType<typeof errorShape> }
)

export interface RequestsApi extends UiApi<RequestsAction, RequestsResult> {
  readonly page: 'requests'
}

// The raw error a dApp receives. describeError() normalizes it, which would hide a changed error class.
function errorShape(error: unknown) {
  if (error === null || typeof error !== 'object') return { type: typeof error }
  const field = (key: string) => { const value: unknown = Reflect.get(error, key); return typeof value === 'string' ? value : null }
  return {
    constructorName: error.constructor?.name ?? null, name: field('name'), errorType: field('errorType'),
    code: field('code'), isError: error instanceof Error
  }
}

export function createRequestsApi(wallet: RequestsWallet, pairing: TemplePairingControl): RequestsApi {
  let sequence = 0
  let result: RequestsResult | null = null
  const getState = (): UiState<RequestsAction, RequestsResult> => {
    const available = { disabled: false, hidden: false }
    return {
      controls: {
        permission: available, 'connect-temple': pairing.getState(), 'sign-raw': available,
        'sign-operation': available, operation: available, account: available
      },
      result
    }
  }
  const updates = stateUpdates(getState)
  pairing.subscribe(updates.publish)

  const sign = (kind: SignKind) => async () => ({
    requestedPayload: requestPayloads[kind],
    response: await wallet.requestSignature(requestPayloads[kind], kind)
  })
  const operations = {
    permission: async () => { await wallet.requestPermissions(); return wallet.activeAccount() },
    'sign-raw': sign('raw'),
    'sign-operation': sign('operation'),
    operation: async () => ({ broadcastHash: await wallet.requestOperation() }),
    account: () => wallet.activeAccount()
  } satisfies Record<Operation, () => Promise<RequestValue>>

  return {
    page: 'requests',
    actions: requestsActions,
    getState,
    subscribe: updates.subscribe,
    async invoke(action) {
      requireAvailable(action, getState().controls)
      if (action === 'connect-temple') return pairing.connectTemple()

      const request = { operation: action, sequence: ++sequence }
      result = { ...request, status: 'pending' }
      updates.publish()
      try {
        result = { ...request, status: 'passed', value: await operations[action]() }
      } catch (error: unknown) {
        result = { ...request, status: 'rejected', error: describeError(error), errorShape: errorShape(error) }
      }
      updates.publish()
    }
  }
}
