import { TezosToolkit } from '@taquito/taquito'
import { NetworkType, SigningType } from '@ecadlabs/beacon-types'
import { tezosNetwork } from './account'
import { parseConsumerConfig } from './config'
import { createTempleWallet } from './temple-wallet'
import { requestPayloads } from './request-payloads'
import { createRequestsApi } from './requests-ui'
import { bindUi } from './ui-binding'

const config = parseConsumerConfig(new URLSearchParams(location.search))

const { wallet, pairing } = createTempleWallet('Temple request types', { type: NetworkType.MAINNET }, config)
const tezos = new TezosToolkit('https://prod.tcinfra.net/rpc/mainnet')
tezos.setWalletProvider(wallet)

const api = createRequestsApi({
  requestPermissions: async () => { await wallet.requestPermissions() },
  async activeAccount() {
    const account = await wallet.client.getActiveAccount()
    return account ? { address: account.address, network: tezosNetwork(account).type } : null
  },
  requestSignature: (payload, kind) => wallet.client.requestSignPayload({
    payload, signingType: kind === 'raw' ? SigningType.RAW : SigningType.OPERATION
  }),
  // The fixture account is unfunded and the spec rejects this request. A returned hash means it was broadcast.
  async requestOperation() {
    const sent = await tezos.wallet.transfer({ to: requestPayloads.recipient, amount: 1, mutez: true }).send()
    return sent.opHash
  }
}, pairing)
bindUi(api, document)
window.dappApi = api
