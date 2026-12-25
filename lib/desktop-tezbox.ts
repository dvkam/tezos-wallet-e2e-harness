import type { DesktopWalletName } from './desktop-wallets.ts'

// The wallet is given an HTTPS URL on this name with no port. Chromium's resolver rule sends the name to the
// run's proxy on a loopback port the system picks, so nothing binds port 443.
export const tezboxTlsHost = 'tezbox.test'
export const desktopTezboxNetwork = 'custom'
// The Tezbox proxy attributes an RPC call to the wallet by this path prefix.
export const desktopTezboxRpc = (wallet: DesktopWalletName) => 'https://' + tezboxTlsHost + '/' + wallet
