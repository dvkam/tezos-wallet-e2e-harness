// The ways a Beacon dApp can reach a wallet. A desktop wallet workflow records the one it used.
export const walletTransports = ['matrix-p2p', 'walletconnect', 'postmessage'] as const
export type WalletTransport = (typeof walletTransports)[number]

// The only transport the desktop wallet workflows drive: a Beacon P2P pairing request handed to the
// wallet as a deep link, answered over a Matrix relay.
export const desktopTransport = 'matrix-p2p' satisfies WalletTransport

// Why the other transports have no desktop wallet workflow. Release rows carry these reasons.
export const unsupportedDesktopTransports = {
  walletconnect: 'The harness has no WalletConnect workflow for this wallet',
  postmessage: 'A desktop wallet cannot receive Beacon postMessage requests, which exist only between a page and a browser extension'
} as const satisfies Partial<Record<WalletTransport, string>>

export type PairingRequest = { type: string; version: string; relayServer: string }
