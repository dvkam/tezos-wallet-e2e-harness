import { TezosToolkit } from '@taquito/taquito'
import { NetworkType, PermissionScope } from '@ecadlabs/beacon-types'
import { parseConsumerConfig } from './config'
import { sandboxChain, sandboxRpc } from './sandbox-chain'
import { createTempleWallet } from './temple-wallet'
import { createSandboxApi } from './sandbox-ui'
import { bindUi } from './ui-binding'

const query = new URLSearchParams(location.search)
const picker = parseConsumerConfig(query)
if (picker.picker !== 'custom') throw new Error('Select the unpacked Temple extension')
const endpoints = sandboxRpc(query.get('rpc'))
const network = { type: NetworkType.CUSTOM, name: sandboxChain.name, rpcUrl: endpoints.temple }
const { wallet, pairing } = createTempleWallet('Temple Tezbox test', network, picker)
const tezos = new TezosToolkit(endpoints.dapp)
tezos.setWalletProvider(wallet)

const api = createSandboxApi({
  getChainId: () => tezos.rpc.getChainId(),
  getGenesis: () => tezos.rpc.getBlockHash({ block: '0' }),
  requestPermissions: () => wallet.requestPermissions({ scopes: [PermissionScope.OPERATION_REQUEST, PermissionScope.SIGN] }),
  activeAccount: () => wallet.client.getActiveAccount(),
  getAddress: () => tezos.wallet.pkh(),
  getPublicKey: () => wallet.getPK(),
  async sendTransfer() {
    const operation = await tezos.wallet.transfer({
      to: sandboxChain.recipient, amount: sandboxChain.amountMutez, mutez: true
    }).send()
    return operation.opHash
  }
}, pairing, network, query.get('mode') === 'transfer')
bindUi(api, document)
window.dappApi = api
