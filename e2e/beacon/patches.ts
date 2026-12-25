// The commits on taquito-patches after v4.9.0-ecad, oldest first, up to the pinned commit.
// `shipped` is false when a commit changes no file of a published package: build scripts, CI,
// compiler settings without source changes, and benchmarks. `uncovered` says why no check in
// the catalogue names a commit that does ship code.
export type Patch = { id: string; pull: number; title: string; shipped: boolean; uncovered?: string }

export const patches: readonly Patch[] = [
  { id: '03dff6c7', pull: 291, title: 'fix(walletconnect): name the missing account instead of throwing TypeError', shipped: true,
    uncovered: 'Only the text of a logged error changes. The session update that the commit describes is refused by sign-client 2.18.0 on both ends when the session has a required chain, as every Beacon dApp proposal has, and a session approved without an account answers ABORTED_ERROR on 4.9.0 and on the patched build alike.' },
  { id: '7c9e27cc', pull: 292, title: 'fix(matrix): use the v3 client API prefix', shipped: true },
  { id: '744c8050', pull: 288, title: 'chore(typecheck): reject unreachable code and unused labels', shipped: false },
  { id: '6e9fb4b9', pull: 289, title: 'fix(core): check indexed reads in storage and enable noUncheckedIndexedAccess', shipped: true },
  { id: 'f8604ff6', pull: 290, title: 'fix(matrix): check indexed reads in peer lookups and enable noUncheckedIndexedAccess', shipped: true },
  { id: '6e0ec30a', pull: 296, title: 'perf(ci): parallelize builds and type checks, route CI by changed files, add stage telemetry', shipped: false },
  { id: 'c4bb7483', pull: 297, title: 'fix(ui,core): keep React and Beacon packages external in beacon-ui, drop bundle.js, share logger state', shipped: true },
  { id: '26a83046', pull: 298, title: 'fix(core,utils,transport-postmessage): check availability pong origin, bound Serializer size, harden openCryptobox', shipped: true },
  { id: '88fd9064', pull: 299, title: 'fix(matrix): back off failed renewals, honour server waits and stop after mid-session deactivation', shipped: true },
  { id: '9c1a2604', pull: 300, title: 'fix(wallet,wc): approve only granted WalletConnect methods and send account changes as session updates', shipped: true },
  { id: '3af796c0', pull: 301, title: 'fix(walletconnect): approve only the consented network', shipped: true },
  { id: 'e1f0cf89', pull: 302, title: 'fix(walletconnect): correlate request ACKs with the dApp request', shipped: true },
  { id: '29884de1', pull: 305, title: 'perf(core): derive crypto box session keys once per peer', shipped: true },
  { id: '4bcf506b', pull: 309, title: 'perf(transport-matrix): dedupe room members and events with a Set', shipped: true },
  { id: '4bb1cc20', pull: 310, title: 'perf(matrix): probe two relays before the rest', shipped: true },
  { id: '65f8e861', pull: 304, title: 'fix(wallet): remove only the changing dApp\'s permissions', shipped: true },
  { id: 'da30b976', pull: 303, title: 'test(bench): add a wire benchmark for the Matrix transport', shipped: false },
  { id: '1e755cb8', pull: 311, title: 'test(bench): replace the Cloudflare location in the recorded cf-ray header', shipped: false },
  { id: '2a803e05', pull: 294, title: 'fix(build): generate wallet lists before build:packages', shipped: false },
  { id: '5b7f760d', pull: 308, title: 'perf(matrix): filter /sync to the events Beacon reads', shipped: true },
  { id: 'bb484c6e', pull: 315, title: 'fix(wallet): match both sender IDs when removing a peer\'s permissions', shipped: true },
  { id: 'ffe3153e', pull: 316, title: 'fix(wallet): reject WalletConnect account changes the session cannot take', shipped: true },
  { id: 'e23ee893', pull: 318, title: 'fix(wallet): finish WalletConnect account changes without waiting for the dApp', shipped: true }
]
