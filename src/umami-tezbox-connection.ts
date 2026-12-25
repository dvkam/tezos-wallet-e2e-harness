import { NetworkType, PermissionScope, TezosOperationType } from '@ecadlabs/beacon-types'
import { TezosToolkit } from '@taquito/taquito'
import { umamiTezboxNetwork, umamiTezboxRpc } from '../lib/umami-tezbox.ts'
import { tezosNetwork } from './account'
import { sandboxChain, sandboxRpc } from './sandbox-chain'
import { createP2PWallet } from './temple-wallet'
import { bindUi } from './ui-binding'
import { createUmamiTezboxApi } from './umami-tezbox-ui'

const network = { type: NetworkType.CUSTOM, name: umamiTezboxNetwork, rpcUrl: umamiTezboxRpc }
const { dapp } = sandboxRpc(new URLSearchParams(location.search).get('rpc'))
const tezos = new TezosToolkit(dapp)
const scopes = [PermissionScope.OPERATION_REQUEST]
const { wallet, p2pPairing } = createP2PWallet('Umami Tezbox test', network, id => acknowledge(id), true)
if (!p2pPairing) throw new Error('Missing Umami pairing control')

async function proveChain() {
  const [chain, genesis] = await Promise.all([tezos.rpc.getChainId(), tezos.rpc.getBlockHash({ block: '0' })])
  if (chain !== sandboxChain.id || genesis !== sandboxChain.genesis) throw new Error('Unexpected dApp Tezbox chain')
}

async function activeAccount() {
  const account = await wallet.client.getActiveAccount()
  const accountNetwork = account ? tezosNetwork(account) : undefined
  if (!account || !accountNetwork || accountNetwork.type !== network.type || accountNetwork.name !== network.name ||
      accountNetwork.rpcUrl !== network.rpcUrl || !account.scopes.includes(PermissionScope.OPERATION_REQUEST)) {
    throw new Error('Umami did not authorize the Tezbox network')
  }
  const { address, publicKey, scopes } = account
  return { address, publicKey, scopes: scopes as PermissionScope[], network: accountNetwork }
}

const { api, acknowledge } = createUmamiTezboxApi({
  async permission() {
    await proveChain()
    const response = await wallet.client.requestPermissions({ scopes })
    return { id: response.id, value: await activeAccount() }
  },
  async transfer() {
    await proveChain()
    await activeAccount()
    const response = await wallet.client.requestOperation({ operationDetails: [{
      kind: TezosOperationType.TRANSACTION,
      destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez)
    }] })
    return { id: response.id, value: response.transactionHash }
  }
}, p2pPairing)
bindUi(api, document)
window.dappApi = api
