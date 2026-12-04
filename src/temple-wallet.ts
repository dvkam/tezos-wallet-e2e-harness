import { BeaconWallet, BeaconEvent } from '@taquito/beacon-wallet'
import { ExtensionMessageTarget, type Network } from '@ecadlabs/beacon-types'
import type { parseConsumerConfig } from './config'
import { createTemplePairing, type TemplePairingControl } from './temple-pairing'

export function createTempleWallet(
  name: string, network: Network, picker: ReturnType<typeof parseConsumerConfig>
): { wallet: BeaconWallet; pairing: TemplePairingControl } {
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
