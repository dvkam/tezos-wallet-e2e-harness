import { tezosNetwork } from './account'
import { parseConsumerConfig } from './config'
import { TezosToolkit } from '@taquito/taquito'
import { createTempleWallet, createP2PWallet } from './temple-wallet'
import { NetworkType, SigningType } from '@ecadlabs/beacon-types'
import { createMainnetApi } from './mainnet-ui'
import { createDefaultPickerApi } from './beacon-picker-ui'
import { bindUi } from './ui-binding'

const config = parseConsumerConfig(new URLSearchParams(location.search))
const appName = config.picker === 'p2p' ? (config.wallet === 'kukai' ? 'Kukai lifecycle test' : 'Umami lifecycle test') : 'Temple stable baseline'
document.title = appName
const heading = document.querySelector('h1')
if (heading) heading.textContent = appName

const network = { type: NetworkType.MAINNET }
const umami = config.picker === 'p2p' && config.wallet === 'umami'
let receiveAcknowledgement: ((id: string) => void) | undefined
const { wallet, pairing, p2pPairing } = config.picker === 'p2p'
  ? createP2PWallet(appName, network, umami ? id => receiveAcknowledgement?.(id) : undefined, umami)
  : createTempleWallet(appName, network, config)
const tezos = new TezosToolkit('https://prod.tcinfra.net/rpc/mainnet')
tezos.setWalletProvider(wallet)
const challenge = '05010000003754657a6f73205369676e6564204d6573736167653a2054656d706c6520737461626c6520626173656c696e652074657374206f6e6c792e'

async function activeAccount() {
  const account = await wallet.client.getActiveAccount()
  return account ? {
    address: account.address,
    publicKey: account.publicKey,
    network: tezosNetwork(account).type
  } : null
}
const api = createMainnetApi({
  async requestPermission() {
    const response = umami ? await wallet.client.requestPermissions() : await wallet.requestPermissions()
    const account = await activeAccount()
    if (!account) throw new Error('Permission completed without an active account')
    return { ...account, address: await tezos.wallet.pkh(), publicKey: await wallet.getPK(),
      ...(response ? { responseId: response.id } : {}) }
  },
  signChallenge: async () => ({
    requestedPayload: challenge,
    response: await wallet.client.requestSignPayload({ payload: challenge, signingType: SigningType.MICHELINE })
  }),
  disconnect: () => wallet.disconnect(),
  activeAccount
}, pairing, p2pPairing,
  umami ? receive => { receiveAcknowledgement = receive } : undefined,
  config.picker === 'default' ? createDefaultPickerApi(document) : undefined)
bindUi(api, document)
window.dappApi = api
