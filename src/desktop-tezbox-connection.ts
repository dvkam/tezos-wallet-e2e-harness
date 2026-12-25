import { NetworkType, PermissionScope, TezosOperationType } from '@ecadlabs/beacon-types'
import { TezosToolkit } from '@taquito/taquito'
import { desktopTezboxNetwork, desktopTezboxRpc } from '../lib/desktop-tezbox.ts'
import { desktopWalletLabels, desktopWalletName } from '../lib/desktop-wallets.ts'
import { tezosNetwork } from './account'
import { sandboxChain, sandboxRpc } from './sandbox-chain'
import { createP2PWallet } from './temple-wallet'
import { bindUi } from './ui-binding'
import { createDesktopTezboxApi } from './desktop-tezbox-ui'

const parameters = new URLSearchParams(location.search)
const walletName = desktopWalletName(parameters.get('wallet'))
const appName = desktopWalletLabels[walletName] + ' Tezbox test'
document.title = appName
const heading = document.querySelector('h1')
if (heading) heading.textContent = appName
const network = { type: NetworkType.CUSTOM, name: desktopTezboxNetwork, rpcUrl: desktopTezboxRpc(walletName) }
const { dapp } = sandboxRpc(parameters.get('rpc'))
const tezos = new TezosToolkit(dapp)
const scopes = [PermissionScope.OPERATION_REQUEST]
const { wallet, p2pPairing } = createP2PWallet(appName, network, id => acknowledge(id), true)
if (!p2pPairing) throw new Error('Missing desktop wallet pairing control')

async function proveChain() {
  const [chain, genesis] = await Promise.all([tezos.rpc.getChainId(), tezos.rpc.getBlockHash({ block: '0' })])
  if (chain !== sandboxChain.id || genesis !== sandboxChain.genesis) throw new Error('Unexpected dApp Tezbox chain')
}

async function activeAccount() {
  const account = await wallet.client.getActiveAccount()
  const accountNetwork = account ? tezosNetwork(account) : undefined
  if (!account || !accountNetwork || accountNetwork.type !== network.type || accountNetwork.name !== network.name ||
      accountNetwork.rpcUrl !== network.rpcUrl || !account.scopes.includes(PermissionScope.OPERATION_REQUEST)) {
    throw new Error(desktopWalletLabels[walletName] + ' did not authorize the Tezbox network')
  }
  const { address, publicKey, scopes } = account
  return { address, publicKey, scopes: scopes as PermissionScope[], network: accountNetwork }
}

const { api, acknowledge } = createDesktopTezboxApi({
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
