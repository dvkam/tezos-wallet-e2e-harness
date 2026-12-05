import type { Network } from '@ecadlabs/beacon-types'

// Newer Beacon releases can return a non-Tezos active account, which has no network.
export function tezosNetwork(account: object): Network {
  const network: unknown = Reflect.get(account, 'network')
  if (network === null || typeof network !== 'object' || typeof Reflect.get(network, 'type') !== 'string') {
    throw new Error('The active account is not a Tezos account')
  }
  return network as Network
}
