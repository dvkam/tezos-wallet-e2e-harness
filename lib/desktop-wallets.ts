// Desktop wallets driven through one shared adapter. Each name is the wallet identity recorded in
// runner targets, evidence, verdicts and release rows. Adding a wallet starts here.
export const desktopWalletNames = ['maroni', 'amami'] as const
export type DesktopWalletName = (typeof desktopWalletNames)[number]

export const desktopWalletLabels: Readonly<Record<DesktopWalletName, string>> = { maroni: 'Maroni', amami: 'Amami' }

export function isDesktopWallet(value: unknown): value is DesktopWalletName {
  return desktopWalletNames.some(name => name === value)
}

export function desktopWalletName(value: unknown): DesktopWalletName {
  if (!isDesktopWallet(value)) throw new Error('Expected a desktop wallet: ' + desktopWalletNames.join(', '))
  return value
}
