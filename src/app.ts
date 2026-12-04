import { parseConsumerConfig } from './config'
import { TezosToolkit } from '@taquito/taquito'
import { createTempleWallet } from './temple-wallet'
import { NetworkType, SigningType } from '@ecadlabs/beacon-types'
import { createMainnetApi } from './mainnet-ui'
import { bindUi } from './ui-binding'

const config = parseConsumerConfig(new URLSearchParams(location.search))
const appName = 'Temple stable baseline'

const { wallet, pairing } = createTempleWallet(appName, { type: NetworkType.MAINNET }, config)
const tezos = new TezosToolkit('https://prod.tcinfra.net/rpc/mainnet')
tezos.setWalletProvider(wallet)
const challenge = '05010000003754657a6f73205369676e6564204d6573736167653a2054656d706c6520737461626c6520626173656c696e652074657374206f6e6c792e'

async function activeAccount() {
  const account = await wallet.client.getActiveAccount()
  return account ? {
    address: account.address,
    publicKey: account.publicKey,
    network: account.network.type
  } : null
}
const api = createMainnetApi({
  async requestPermission() {
    await wallet.requestPermissions()
    const account = await activeAccount()
    if (!account) throw new Error('Permission completed without an active account')
    return { ...account, address: await tezos.wallet.pkh(), publicKey: await wallet.getPK() }
  },
  signChallenge: async () => ({
    requestedPayload: challenge,
    response: await wallet.client.requestSignPayload({ payload: challenge, signingType: SigningType.MICHELINE })
  }),
  disconnect: () => wallet.disconnect(),
  activeAccount
}, pairing)
bindUi(api, document)
window.dappApi = api
