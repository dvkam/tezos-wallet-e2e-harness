import { NetworkType, PermissionScope, TezosOperationType } from '@ecadlabs/beacon-types'
import { TezosToolkit } from '@taquito/taquito'
import { kukaiTezboxOrigin, kukaiTezboxRpc } from '../lib/kukai-tezbox.mjs'
import { tezosNetwork } from './account'
import { createKukaiTezboxApi } from './kukai-tezbox-ui'
import { sandboxChain } from './sandbox-chain'
import { createP2PWallet } from './temple-wallet'
import { bindUi } from './ui-binding'

const network = { type: NetworkType.CUSTOM, name: sandboxChain.name, rpcUrl: kukaiTezboxRpc }
const { wallet, p2pPairing } = createP2PWallet('Kukai Tezbox variant test', network)
if (!p2pPairing) throw new Error('Missing Kukai pairing control')
const tezos = new TezosToolkit(kukaiTezboxOrigin + '/dapp')
const scopes = [PermissionScope.OPERATION_REQUEST]

async function proveChain() {
  const [chain, genesis] = await Promise.all([tezos.rpc.getChainId(), tezos.rpc.getBlockHash({ block: '0' })])
  if (chain !== sandboxChain.id || genesis !== sandboxChain.genesis) throw new Error('Unexpected dApp Tezbox chain')
}

async function activeAccount() {
  const account = await wallet.client.getActiveAccount()
  const accountNetwork = account ? tezosNetwork(account) : undefined
  if (!account || !accountNetwork || accountNetwork.type !== network.type || accountNetwork.name !== network.name ||
      accountNetwork.rpcUrl !== network.rpcUrl || !account.scopes.includes(PermissionScope.OPERATION_REQUEST)) {
    throw new Error('Kukai did not authorize the compiled Tezbox network')
  }
  const { address, publicKey, scopes } = account
  return { address, publicKey, scopes: scopes as PermissionScope[], network: accountNetwork }
}

const api = createKukaiTezboxApi({
  async permission() {
    await proveChain()
    await wallet.requestPermissions({ scopes })
    return activeAccount()
  },
  async transfer() {
    await proveChain()
    await activeAccount()
    const result = await wallet.client.requestOperation({ operationDetails: [{
      kind: TezosOperationType.TRANSACTION,
      destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez)
    }] })
    return result.transactionHash
  }
}, p2pPairing)
bindUi(api, document)
window.dappApi = api
