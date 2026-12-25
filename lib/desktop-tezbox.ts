import type { DesktopWalletName } from './desktop-wallets.ts'

export const tezboxTlsHost = 'tezbox.test'
export const tezboxTlsPort = 443
export const desktopTezboxNetwork = 'custom'
// The Tezbox proxy attributes an RPC call to the wallet by this path prefix.
export const desktopTezboxRpc = (wallet: DesktopWalletName) => 'https://' + tezboxTlsHost + '/' + wallet
