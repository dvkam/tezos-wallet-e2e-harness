import type { MainnetApi } from './mainnet-ui.ts'
import type { KukaiTezboxApi } from './kukai-tezbox-ui.ts'
import type { P2PPairingState } from './p2p-pairing.ts'
import type { RequestsApi } from './requests-ui.ts'
import type { SandboxApi } from './sandbox-ui.ts'
import type { ShadownetApi } from './shadownet-ui.ts'
import type { DesktopTezboxApi } from './desktop-tezbox-ui.ts'

export interface ControlState {
  readonly disabled: boolean
  readonly hidden: boolean
}

export interface UiState<Action extends string, Result> {
  readonly controls: Readonly<Record<Action, ControlState>>
  readonly result: Result | null
  readonly p2pPairing?: P2PPairingState
}

export interface UiApi<Action extends string, Result> {
  readonly actions: readonly Action[]
  invoke(action: Action): Promise<void>
  getState(): UiState<Action, Result>
  subscribe(listener: (state: UiState<Action, Result>) => void): () => void
}

declare global {
  interface Window {
    dappApi?: MainnetApi | RequestsApi | SandboxApi | ShadownetApi | KukaiTezboxApi | DesktopTezboxApi
  }
}

export function stateUpdates<State>(getState: () => State) {
  const listeners = new Set<(state: State) => void>()
  let publishing = false
  let dirty = false
  return {
    subscribe(listener: (state: State) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    publish() {
      dirty = true
      if (publishing) return
      publishing = true
      try {
        while (dirty) {
          dirty = false
          const state = getState()
          for (const listener of [...listeners]) {
            if (listeners.has(listener)) listener(state)
          }
        }
      } finally {
        publishing = false
      }
    }
  }
}

export function requireAvailable<Action extends string>(
  action: Action, controls: Readonly<Record<Action, ControlState>>
) {
  if (!Object.hasOwn(controls, action)) throw new Error('Unknown action: ' + action)
  if (controls[action].disabled || controls[action].hidden) throw new Error('Action unavailable: ' + action)
}
