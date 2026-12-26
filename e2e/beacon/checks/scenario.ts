// Shared set-up for checks that run Beacon peers against the local relays.
import { mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { MatrixWorld, startRelays, type RelayGroup } from '../support/matrix-relay.ts'
import { sleep, spawnPeer, type Outcome, type Peer, type PeerRole } from '../support/peers.ts'
import { startWcRelay, type WcRelay } from '../support/wc-relay.ts'

export type CheckOutcome = { status: 'pass' | 'fail' | 'not-applicable'; detail: string; observed?: unknown }
export type PeerFindings = { refusedHosts: string[]; peerErrors: string[]; deadPeers: string[] }

/** What the peers of one check were refused, what they swallowed, and which of them ended without being stopped. */
export function summarisePeers(peers: readonly { name: string; refused: readonly { host: string; port?: number }[]; uncaught: readonly string[]; died?: string | undefined }[]): PeerFindings {
  const refused = new Set<string>()
  const errors: string[] = []
  const dead: string[] = []
  for (const peer of peers) {
    for (const entry of peer.refused) refused.add(entry.host + (entry.port === undefined ? '' : ':' + entry.port))
    for (const line of peer.uncaught) errors.push(peer.name + ': ' + line)
    if (peer.died) dead.push(peer.name + ' ' + peer.died)
  }
  return { refusedHosts: [...refused].sort(), peerErrors: errors, deadPeers: dead }
}
export type RelayCheck = {
  id: string
  timeoutMs?: number
  /** Hosts outside this machine that the check's peers may reach. Only the public smoke names any. */
  publicHosts?: readonly string[]
  run(environment: Environment): Promise<CheckOutcome>
}
export type Tls = { key: string; cert: string; certPath: string }

export const signPayload = '05010000004254657a6f73205369676e6564204d6573736167653a207465737455726c20323032332d30322d30385431303a33363a31382e3435345a2048656c6c6f20576f726c64'
export const signRequest = { signingType: 'micheline', payload: signPayload }
export const firstAccount = { address: 'tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw', publicKey: '3b92229274683b338cf8b040cf91ac0f8e19e410f06eda5537ef077e718e0026' }
export const secondAccount = { address: 'tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb', publicKey: 'edpkvGfYw3LyB1UcCahKQk4rF2tvbMUk8GFiTuMjL75uGXrpvKXhjn' }

export const verdict = (problems: string[], observed: unknown, passed: string): CheckOutcome =>
  problems.length ? { status: 'fail', detail: problems.join('; '), observed } : { status: 'pass', detail: passed, observed }

/** One check's relays, peers and scratch files. The dApp and the wallet can come from different lanes. */
export class Environment {
  /** `previous` is an older installation, for checks that upgrade one side in place. */
  readonly lanes: { dapp: string; wallet: string; previous?: string }
  readonly tls: Tls
  readonly directory: string
  private readonly closers: (() => Promise<unknown>)[] = []
  private readonly peers: { name: string; peer: Peer }[] = []
  private readonly publicHosts: readonly string[]
  private storageFiles = 0
  private closed = false

  constructor(lanes: { dapp: string; wallet: string; previous?: string }, tls: Tls, directory: string, publicHosts: readonly string[] = []) {
    this.lanes = lanes
    this.tls = tls
    this.directory = directory
    this.publicHosts = publicHosts
  }

  /** `publicHosts` are the hosts outside this machine that the check's peers may be allowed to reach. */
  static async create(lanes: { dapp: string; wallet: string; previous?: string }, tls: Tls, root: string, id: string, publicHosts: readonly string[] = []) {
    return new Environment(lanes, tls, await mkdtemp(path.join(root, id.replaceAll(/[^a-z0-9]+/gi, '-') + '-')), publicHosts)
  }

  async matrix(count: number, world?: MatrixWorld): Promise<RelayGroup> {
    this.assertOpen()
    const group = await startRelays({ count, tls: this.tls, ...(world ? { world } : {}) })
    await this.onClose(() => group.close())
    return group
  }

  async walletConnect(): Promise<WcRelay> {
    this.assertOpen()
    const relay = await startWcRelay()
    await this.onClose(() => relay.close())
    return relay
  }

  storage(label: string) {
    return path.join(this.directory, label + '-' + ++this.storageFiles + '.json')
  }

  /** Start a peer. `storageFile` lets a second process continue on what a first one stored. */
  async peer(role: PeerRole, name: string, config: Record<string, unknown>, options: { lane?: 'dapp' | 'wallet' | 'previous'; storageFile?: string; start?: boolean } = {}): Promise<Peer> {
    const laneDirectory = this.lanes[options.lane ?? (role === 'wallet' ? 'wallet' : 'dapp')]
    if (!laneDirectory) throw new Error('No installation for the ' + options.lane + ' lane')
    const allowHosts = (config as { allowHosts?: unknown }).allowHosts
    if (allowHosts !== undefined && !(Array.isArray(allowHosts) && allowHosts.every(host => this.publicHosts.includes(host)))) {
      throw new Error('The peer ' + name + ' may not reach other machines: this check names no such host')
    }
    this.assertOpen()
    const peer = await spawnPeer({
      role,
      laneDirectory,
      storageFile: options.storageFile ?? this.storage(name.replaceAll(/[^a-z0-9]+/gi, '-')),
      config: { name, ...config },
      caPath: this.tls.certPath,
      onFork: kill => this.closers.push(kill)
    })
    this.peers.push({ name, peer })
    if (options.start !== false) await peer.command('start')
    return peer
  }

  /** What every peer of this check reported while it ran, also those the check has stopped since. */
  findings(): PeerFindings {
    return summarisePeers(this.peers.map(({ name, peer }) => ({ name, refused: peer.refused, uncaught: peer.uncaught, died: peer.died() })))
  }

  /** Stop everything this check started. A check that is still running after its time limit can start nothing more. */
  async close() {
    this.closed = true
    for (const close of this.closers.reverse()) await close().catch(() => undefined)
  }

  private assertOpen() {
    if (this.closed) throw new Error('The check has ended, so it can start nothing more')
  }

  /** Close this with the environment, or at once if the environment closed while it was starting. */
  private async onClose(close: () => Promise<unknown>) {
    if (!this.closed) { this.closers.push(close); return }
    await close().catch(() => undefined)
    this.assertOpen()
  }
}

export const nodes = (group: RelayGroup) => ({ 'europe-west': group.relays.map(relay => relay.host) })

// A Beacon dApp refuses its third request within five seconds ("rate limit reached").
// The checks are not about that limit, so space the requests of each dApp.
const recentRequests = new WeakMap<Peer, number[]>()
export async function paced(dapp: Peer) {
  const recent = (recentRequests.get(dapp) ?? []).filter(at => Date.now() - at < 6_500)
  if (recent.length >= 2) await sleep(recent[0]! + 6_500 - Date.now())
  recentRequests.set(dapp, [...recent.slice(-1), Date.now()])
}

/** Start a dApp request and wait for its outcome, or for the timeout. */
export async function request(dapp: Peer, method: string, input: unknown, timeoutMs = 20_000): Promise<Outcome> {
  await paced(dapp)
  return settle((await dapp.background(method, input)).done, timeoutMs, method)
}

/** Pair a dApp with a wallet over Matrix: the dApp asks for permissions, the wallet scans the request. */
export async function pairP2P(dapp: Peer, wallet: Peer, timeoutMs = 30_000): Promise<Outcome> {
  await paced(dapp)
  const since = dapp.mark()
  const permission = await dapp.background('requestPermissions')
  await dapp.waitFor('PAIR_INIT', { since, timeoutMs })
  const pairing = await dapp.command('pairing', { transport: 'p2p' }, timeoutMs)
  await wallet.command('addPeer', { pairing }, timeoutMs)
  return settle(permission.done, timeoutMs, 'permission request')
}

/** Pair a Beacon dApp with a Beacon wallet over WalletConnect. */
export async function pairWalletConnect(dapp: Peer, wallet: Peer, timeoutMs = 30_000): Promise<Outcome> {
  await paced(dapp)
  const since = dapp.mark()
  const permission = await dapp.background('requestPermissions')
  await dapp.waitFor('PAIR_INIT', { since, timeoutMs })
  const uri = await walletConnectUri(dapp, timeoutMs)
  if (!uri) return { error: { name: 'Error', message: 'The dApp produced no WalletConnect URI' } }
  await wallet.command('addWalletConnectPeer', { uri }, timeoutMs)
  return settle(permission.done, timeoutMs, 'permission request')
}

/** The dApp's WalletConnect pairing URI. 4.8.x resolves to the URI itself, later versions to an object that holds it. */
export async function walletConnectUri(dapp: Peer, timeoutMs = 30_000) {
  const pairing = await dapp.command('pairing', { transport: 'walletconnect' }, timeoutMs) as string | { uri?: string } | null
  return typeof pairing === 'string' ? pairing : pairing?.uri
}

/** An outcome, or a timeout error in the same shape. */
export async function settle(done: Promise<Outcome>, timeoutMs: number, label: string): Promise<Outcome> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<Outcome>(resolve => {
    timer = setTimeout(() => resolve({ error: { name: 'Timeout', message: 'No answer to the ' + label + ' within ' + timeoutMs + ' ms' } }), timeoutMs)
  })
  try { return await Promise.race([done, expired]) } finally { clearTimeout(timer) }
}

export const sign = (dapp: Peer, timeoutMs = 20_000) => request(dapp, 'requestSignPayload', signRequest, timeoutMs)
export const operationRequest = { operationDetails: [{ kind: 'transaction', destination: firstAccount.address, amount: '1' }] }

export const failed = (outcome: Outcome) => outcome.error ? outcome.error.name + ': ' + outcome.error.message : undefined
