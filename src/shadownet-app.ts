import { TezosToolkit } from '@taquito/taquito'
import { NetworkType, PermissionScope } from '@ecadlabs/beacon-types'
import { tezosNetwork } from './account'
import { parseConsumerConfig } from './config'
import { sandboxChain, sandboxRpc } from './sandbox-chain'
import { shadownet } from '../lib/shadownet'
import { transferPlan } from '../lib/bounded-transfer'
import { createShadownetApi } from './shadownet-ui'
import { createTempleWallet } from './temple-wallet'
import { bindUi } from './ui-binding'

const query = new URLSearchParams(location.search)
const picker = parseConsumerConfig(query)
if (picker.picker !== 'custom') throw new Error('Select the unpacked Temple extension')
const endpoints = sandboxRpc(query.get('rpc'))
const mode = query.get('mode')
const plan = mode === 'live' || mode === 'control' ? transferPlan.parse({
  source: query.get('source'), recipient: query.get('recipient'), amountMutez: Number(query.get('amountMutez')),
  maxFeeMutez: Number(query.get('maxFeeMutez')), maxBurnMutez: Number(query.get('maxBurnMutez'))
}) : undefined
const network = { type: NetworkType.CUSTOM, name: plan ? 'Bounded transfer' : 'Shadownet read-only', rpcUrl: endpoints.temple }
const { wallet, pairing } = createTempleWallet('Temple Shadownet preflight', network, picker)
const tezos = new TezosToolkit(endpoints.dapp)
tezos.setWalletProvider(wallet)
const api = createShadownetApi({
  getChainId: () => tezos.rpc.getChainId(),
  getGenesis: () => tezos.rpc.getBlockHash({ block: '0' }),
  requestPermissions: async () => { await wallet.requestPermissions({ scopes: [PermissionScope.OPERATION_REQUEST, PermissionScope.SIGN] }) },
  activeAccount: async () => {
    const account = await wallet.client.getActiveAccount()
    return account ? { network: tezosNetwork(account) } : null
  },
  getAddress: () => tezos.wallet.pkh(),
  async sendTransfer(plan) {
    const sent = await tezos.wallet.transfer({ to: plan.recipient, amount: plan.amountMutez, mutez: true }).send()
    return sent.opHash
  }
}, pairing, plan && { plan, network, chain: mode === 'control' ? sandboxChain : shadownet })
bindUi(api, document)
window.dappApi = api
