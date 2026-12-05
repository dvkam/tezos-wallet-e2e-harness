import type { AccountInfo, Network } from '@ecadlabs/beacon-types'
import { describeError } from './errors.ts'
import { sandboxChain } from './sandbox-chain.ts'
import type { TemplePairingControl } from './temple-pairing.ts'
import { requireAvailable, stateUpdates, type UiApi, type UiState } from './ui-api.ts'

export const sandboxActions = ['permission', 'transfer', 'connect-temple'] as const
type SandboxAction = typeof sandboxActions[number]

type AccountNetwork = Pick<AccountInfo, 'network' | 'scopes'>
interface SandboxWallet {
  getChainId(): Promise<string>
  getGenesis(): Promise<string>
  requestPermissions(): Promise<void>
  activeAccount(): Promise<AccountNetwork | null | undefined>
  getAddress(): Promise<string>
  getPublicKey(): Promise<string>
  sendTransfer(): Promise<string>
}

type SandboxResult =
  | ({ status: 'passed'; address: string; publicKey: string } & AccountNetwork)
  | { status: 'rejected'; error: ReturnType<typeof describeError>; operation?: 'transfer' }
  | { operation: 'transfer'; status: 'passed'; hash: string }

export interface SandboxApi extends UiApi<SandboxAction, SandboxResult> {
  readonly page: 'sandbox'
}

export function createSandboxApi(
  wallet: SandboxWallet, pairing: TemplePairingControl, network: Network, transferMode: boolean
): SandboxApi {
  let permissionRequested = false
  let permissionPassed = false
  let transferRequested = false
  let result: SandboxResult | null = null

  const getState = (): UiState<SandboxAction, SandboxResult> => ({
    controls: {
      permission: { hidden: false, disabled: permissionRequested },
      transfer: { hidden: false, disabled: !transferMode || !permissionPassed || transferRequested },
      'connect-temple': pairing.getState()
    },
    result
  })
  const updates = stateUpdates(getState)
  pairing.subscribe(updates.publish)

  async function requestPermission() {
    permissionRequested = true
    updates.publish()
    try {
      if (await wallet.getChainId() !== sandboxChain.id) throw new Error('Unexpected dApp chain ID')
      await wallet.requestPermissions()
      const account = await wallet.activeAccount()
      if (!account) throw new Error('Sandbox permission returned without an account')
      result = {
        status: 'passed',
        address: await wallet.getAddress(),
        publicKey: await wallet.getPublicKey(),
        network: account.network,
        scopes: account.scopes
      }
      permissionPassed = true
    } catch (error) {
      result = { status: 'rejected', error: describeError(error) }
    }
    updates.publish()
  }

  async function transfer() {
    transferRequested = true
    updates.publish()
    try {
      const account = await wallet.activeAccount()
      if (!account || account.network.type !== network.type || account.network.name !== network.name ||
          account.network.rpcUrl !== network.rpcUrl) {
        throw new Error('The active account is outside the sandbox network')
      }
      if (await wallet.getChainId() !== sandboxChain.id || await wallet.getGenesis() !== sandboxChain.genesis) {
        throw new Error('The sandbox chain changed before transfer')
      }
      result = { operation: 'transfer', status: 'passed', hash: await wallet.sendTransfer() }
    } catch (error) {
      result = { operation: 'transfer', status: 'rejected', error: describeError(error) }
    }
    updates.publish()
  }

  return {
    page: 'sandbox',
    actions: sandboxActions,
    getState,
    subscribe: updates.subscribe,
    async invoke(action) {
      requireAvailable(action, getState().controls)
      switch (action) {
        case 'connect-temple': return pairing.connectTemple()
        case 'permission': return requestPermission()
        case 'transfer': return transfer()
      }
    }
  }
}
