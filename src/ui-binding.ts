import type { UiApi, UiState } from './ui-api.ts'

export function bindUi<Action extends string, Result>(api: UiApi<Action, Result>, document: Document) {
  const result = document.getElementById('result')
  if (!result) throw new Error('Result display is missing')
  const p2pPairing = document.getElementById('pairing-p2p')

  const controls = api.actions.map(id => {
    const control = document.getElementById(id)
    if (!control || control.tagName !== 'BUTTON') throw new Error('Missing action button: ' + id)
    return { id, control: control as HTMLButtonElement }
  })
  for (const { id, control } of controls) {
    control.addEventListener('click', () => { void api.invoke(id) })
  }
  const render = (state: UiState<Action, Result>) => {
    for (const { id, control } of controls) {
      const { disabled, hidden } = state.controls[id]
      control.disabled = disabled
      control.hidden = hidden
    }
    result.textContent = state.result === null ? '' : JSON.stringify(state.result)
    if (state.p2pPairing) {
      if (!p2pPairing) throw new Error('P2P pairing display is missing')
      p2pPairing.textContent = state.p2pPairing.descriptor
      if (state.p2pPairing.ready !== undefined) p2pPairing.dataset.ready = String(state.p2pPairing.ready)
    }
  }

  render(api.getState())
  api.subscribe(render)
  result.dataset.ready = 'true'
}
