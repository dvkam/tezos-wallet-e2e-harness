import { stateUpdates } from './ui-api.ts'

export interface P2PPairingState {
  readonly ready: boolean | undefined
  readonly descriptor: string
}

export function createP2PPairing() {
  let ready: P2PPairingState['ready']
  let descriptor = ''
  const getState = (): P2PPairingState => ({ ready, descriptor })
  const updates = stateUpdates(getState)
  return {
    getState,
    subscribe: updates.subscribe,
    reset() {
      ready = false
      descriptor = ''
      updates.publish()
    },
    async prepare(peerInfo: Promise<string>) {
      ready = false
      updates.publish()
      descriptor = await peerInfo
      ready = true
      updates.publish()
    }
  }
}

export type P2PPairingControl = Pick<ReturnType<typeof createP2PPairing>, 'getState' | 'reset' | 'subscribe'>
