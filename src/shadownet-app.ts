import { TezosToolkit } from '@taquito/taquito'
import { NetworkType, PermissionScope } from '@ecadlabs/beacon-types'
import { parseConsumerConfig } from './config'
import { sandboxRpc } from './sandbox-chain'
import { createShadownetApi } from './shadownet-ui'
import { createTempleWallet } from './temple-wallet'
import { bindUi } from './ui-binding'

const query = new URLSearchParams(location.search)
const picker = parseConsumerConfig(query)
if (picker.picker !== 'custom') throw new Error('Select the unpacked Temple extension')
const endpoints = sandboxRpc(query.get('rpc'))
const network = { type: NetworkType.CUSTOM, name: 'Shadownet read-only', rpcUrl: endpoints.temple }
const { wallet, pairing } = createTempleWallet('Temple Shadownet preflight', network, picker)
const tezos = new TezosToolkit(endpoints.dapp)
tezos.setWalletProvider(wallet)
const api = createShadownetApi({
  getChainId: () => tezos.rpc.getChainId(),
  getGenesis: () => tezos.rpc.getBlockHash({ block: '0' }),
  requestPermissions: () => wallet.requestPermissions({ scopes: [PermissionScope.OPERATION_REQUEST, PermissionScope.SIGN] }),
  activeAccount: () => wallet.client.getActiveAccount(),
  getAddress: () => tezos.wallet.pkh()
}, pairing)
bindUi(api, document)
window.dappApi = api
