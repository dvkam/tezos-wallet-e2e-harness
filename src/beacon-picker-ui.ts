type PickerAction = { kind: 'expand' } | { kind: 'select'; label: string }

export interface DefaultPickerApi {
  available(action: PickerAction): boolean
  invoke(action: PickerAction): void
}

export function createDefaultPickerApi(document: Document): DefaultPickerApi {
  function control(action: PickerAction): HTMLElement | undefined {
    const shadow = document.querySelector('beacon-alert')?.shadowRoot
    const label = action.kind === 'expand' ? 'Show more' : action.label
    const matches = Array.from(shadow?.querySelectorAll<HTMLElement>('.alert-modal-show *') ?? [])
      .filter(element => element.textContent?.trim() === label &&
        !Array.from(element.children).some(child => child.textContent?.trim() === label) &&
        element.getClientRects().length > 0)
    return matches.length === 1 ? matches[0] : undefined
  }
  return {
    available: action => Boolean(control(action)),
    invoke(action) {
      const element = control(action)
      if (!element) throw new Error('Beacon picker control is not uniquely visible')
      element.click()
    }
  }
}
