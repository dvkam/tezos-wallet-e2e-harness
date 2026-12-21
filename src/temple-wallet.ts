import { BeaconWallet, BeaconEvent } from '@taquito/beacon-wallet'
import { ExtensionMessageTarget, type Network } from '@ecadlabs/beacon-types'
import type { parseConsumerConfig } from './config'
import { createP2PPairing, type P2PPairingControl } from './p2p-pairing'
import { createTemplePairing, type TemplePairingControl } from './temple-pairing'

interface WalletConnection {
  wallet: BeaconWallet
  pairing: TemplePairingControl
  p2pPairing?: P2PPairingControl
}

export function createTempleWallet(
  name: string, network: Network, picker: ReturnType<typeof parseConsumerConfig>
): WalletConnection {
  const pairing = createTemplePairing(picker.picker === 'custom' ? payload => {
    window.postMessage({
      target: ExtensionMessageTarget.EXTENSION,
      payload,
      targetId: picker.extensionId
    }, location.origin)
  } : undefined)
  const wallet = new BeaconWallet({
    name,
    network,
    eventHandlers: picker.picker === 'custom' ? {
      [BeaconEvent.PAIR_INIT]: {
        handler: async data => {
          pairing.prepare(await data.postmessagePeerInfo)
        }
      }
    } : undefined
  })
  return { wallet, pairing }
}

// The P2P descriptor is the public pairing link consumed by web and desktop wallets.
export function createP2PWallet(
  name: string, network: Network, onAcknowledgement?: (id: string) => void,
  disableDefaultEvents = false
): WalletConnection {
  const p2pPairing = createP2PPairing()
  const wallet = new BeaconWallet({
    name, network, enableMetrics: false, disableDefaultEvents,
    eventHandlers: {
      [BeaconEvent.PAIR_INIT]: { handler: data => p2pPairing.prepare(data.p2pPeerInfo) },
      ...(onAcknowledgement ? {
        [BeaconEvent.ACKNOWLEDGE_RECEIVED]: {
          handler: data => {
            if ('message' in data && data.message) onAcknowledgement(data.message.id)
          }
        }
      } : {})
    }
  })
  return { wallet, pairing: createTemplePairing(undefined), p2pPairing }
}
