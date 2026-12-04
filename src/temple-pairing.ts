import { stateUpdates, type ControlState } from './ui-api.ts'

export function createTemplePairing(send: ((payload: string) => void) | undefined) {
  let payload: string | undefined
  const getState = (): ControlState => ({ hidden: !send, disabled: !send || !payload })
  const updates = stateUpdates(getState)
  return {
    getState,
    subscribe: updates.subscribe,
    prepare(value: string) {
      if (!send) return
      payload = value
      updates.publish()
    },
    connectTemple() {
      if (!send || !payload) throw new Error('Pairing is not ready')
      send(payload)
      payload = undefined
      updates.publish()
    }
  }
}

export type TemplePairingControl = Pick<ReturnType<typeof createTemplePairing>, 'connectTemple' | 'getState' | 'subscribe'>
