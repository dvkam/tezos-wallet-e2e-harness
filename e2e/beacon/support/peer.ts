// One Beacon dApp or wallet in its own process, driven over IPC. It loads the Beacon packages
// installed in a lane directory, so two peers can run different SDK versions. localStorage is a
// JSON file: a later process started on the same file sees what an earlier one left behind.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { recordFetch } from './http-record.ts'
import { installNetGuard } from './net-guard.ts'
import { describeUncaught } from './uncaught.ts'

type PeerConfig = {
  name: string
  matrixNodes?: Record<string, string[]>
  walletConnect?: { projectId: string; relayUrl: string }
  origin?: string
  /** Hosts besides loopback that this peer may reach. Only the public relay smoke sets it. */
  allowHosts?: string[]
  network?: { type: string }
  dappOptions?: Record<string, unknown>
  /** Wallet only: answer requests itself, or forward them and wait for a respond command. */
  respond?: 'auto' | 'manual'
  account?: { address: string; publicKey: string }
}

const [role, laneDirectory, storageFile, configText] = process.argv.slice(2)
if ((role !== 'dapp' && role !== 'wallet' && role !== 'walletconnect') || !laneDirectory || !storageFile || !configText) {
  throw new Error('Usage: peer.ts dapp|wallet|walletconnect <lane directory> <storage file> <config json>')
}
const config = JSON.parse(configText) as PeerConfig
const send = (message: Record<string, unknown>) => { if (process.connected) process.send!(message) }
// The parent hears of every refused connection at once, so the record survives the end of this process.
const guard = installNetGuard(config.allowHosts ?? [], connection => send({ type: 'refused', host: connection.host, port: connection.port }))
// Before the SDK loads, so that every Matrix request of it is on record.
globalThis.fetch = recordFetch(globalThis.fetch, record => send({ type: 'http', record }))

const store = new Map<string, string>(existsSync(storageFile) ? JSON.parse(readFileSync(storageFile, 'utf8')) as [string, string][] : [])
const persist = () => writeFileSync(storageFile, JSON.stringify([...store]))
const localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, String(value)); persist() },
  removeItem: (key: string) => { store.delete(key); persist() },
  clear: () => { store.clear(); persist() },
  key: (index: number) => [...store.keys()][index] ?? null,
  get length() { return store.size }
}
const require = createRequire(path.join(path.resolve(laneDirectory), 'package.json'))
// The dApp's WalletConnect client keeps its sessions in IndexedDB, which Node does not have.
// Load the shim before `window` exists, so it installs itself on globalThis.
require('fake-indexeddb/auto')
// sign-client 2.18 picks the global WebSocket when there is one, then calls socket.on('ping'),
// which only the ws package has. Node 22 and later define a global WebSocket, so remove it.
delete (globalThis as { WebSocket?: unknown }).WebSocket
// A page without a document: storage, wake events and platform checks work, UI does not.
const page = new EventTarget()
Object.assign(page, {
  localStorage,
  indexedDB: globalThis.indexedDB,
  navigator: globalThis.navigator,
  location: new URL(config.origin ?? 'http://localhost:1234/'),
  open: () => null,
  postMessage: () => undefined,
  matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })
})
Object.assign(globalThis, { localStorage, window: page })

const consoleLines: string[] = []
const uncaught: string[] = []
for (const method of ['log', 'info', 'debug', 'warn', 'error', 'group', 'groupCollapsed', 'groupEnd', 'time', 'timeEnd', 'timeLog'] as const) {
  const original = (console as unknown as Record<string, (...args: unknown[]) => void>)[method]!.bind(console);
  (console as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
    if (process.env.BEACON_PEER_CONSOLE) original(role, ...args)
    if (method === 'warn' || method === 'error') consoleLines.push(method + ': ' + args.map(text).join(' ').slice(0, 2000))
    if (consoleLines.length > 2000) consoleLines.shift()
  }
}

function text(value: unknown): string {
  if (value instanceof Error) return value.name + ': ' + value.message
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
}
function plain(value: unknown): unknown {
  if (value === undefined) return null
  if (value instanceof Error) return describeError(value)
  try { return JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item)) } catch { return String(value) }
}
function describeError(error: unknown) {
  const record = (error ?? {}) as Record<string, unknown>
  // sign-client rejects with plain JSON-RPC error objects, sometimes wrapped in { error }.
  const inner = (typeof record.error === 'object' && record.error !== null ? record.error : record) as Record<string, unknown>
  const code = record.code ?? inner.code
  return {
    name: String(record.name ?? 'Error'),
    message: typeof record.message === 'string' ? record.message : typeof inner.message === 'string' ? inner.message : text(error),
    ...(record.errorType === undefined ? {} : { errorType: record.errorType }),
    ...(code === undefined ? {} : { code }),
    ...(inner.data === undefined ? {} : { data: inner.data }),
    ...(record.title === undefined ? {} : { title: record.title }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.topic === undefined ? {} : { topic: record.topic })
  }
}

const core = require('@ecadlabs/beacon-core')
const types = require('@ecadlabs/beacon-types')
const logLines: string[] = []
const sink = (level: string) => (name: string, method: string, args: unknown[]) => {
  logLines.push(level + ' ' + name + ' ' + method + ' ' + (Array.isArray(args) ? args.map(text).join(' ') : text(args)).slice(0, 2000))
  if (logLines.length > 5000) logLines.shift()
}
try {
  core.setLogger({ debug: sink('debug'), log: sink('log'), warn: sink('warn'), error: sink('error'), time: () => undefined, timeLog: () => undefined })
  core.setDebugEnabled?.(true)
} catch { /* Older SDKs keep their own logger. */ }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let client: any
const pairing: Record<string, Promise<string> | undefined> = {}
const background = new Map<number, Promise<unknown>>()
let nextOperation = 1
const account = config.account ?? {
  address: 'tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw',
  publicKey: '3b92229274683b338cf8b040cf91ac0f8e19e410f06eda5537ef077e718e0026'
}

async function startDApp() {
  const { DAppClient, BeaconEvent } = require('@ecadlabs/beacon-dapp')
  const eventHandlers: Record<string, { handler: (data: unknown) => Promise<void> }> = {}
  for (const event of Object.values(BeaconEvent) as string[]) {
    eventHandlers[event] = {
      handler: async (data: unknown) => {
        if (event === BeaconEvent.PAIR_INIT) {
          const info = data as { p2pPeerInfo?: Promise<string>; walletConnectPeerInfo?: Promise<string> }
          // The promises are lazy in some builds: touch one only when a test asks for it.
          pairing.p2p = undefined
          pairing.walletconnect = undefined
          pairingSources.p2p = () => Promise.resolve(info.p2pPeerInfo as Promise<string>)
          pairingSources.walletconnect = () => Promise.resolve(info.walletConnectPeerInfo as Promise<string>)
          send({ type: 'event', name: event, data: null })
          return
        }
        send({ type: 'event', name: event, data: plain(data) })
      }
    }
  }
  client = new DAppClient({
    name: config.name,
    storage: new core.LocalStorage('dapp'),
    disableDefaultEvents: true,
    eventHandlers,
    ...(config.matrixNodes ? { matrixNodes: config.matrixNodes } : {}),
    ...(config.walletConnect ? { walletConnectOptions: config.walletConnect } : {}),
    ...(config.network ? { network: config.network } : {}),
    enableMetrics: false,
    ...config.dappOptions
  })
}
const pairingSources: Record<string, (() => Promise<string>) | undefined> = {}
const received = new Map<string, Record<string, unknown>>()

async function startWallet() {
  const { WalletClient } = require('@ecadlabs/beacon-wallet')
  client = new WalletClient({
    name: config.name,
    storage: new core.LocalStorage('wallet'),
    ...(config.matrixNodes ? { matrixNodes: config.matrixNodes } : {}),
    ...(config.walletConnect ? { walletConnectOptions: { ...config.walletConnect, storage: memoryKeyValueStorage(), telemetryEnabled: false } } : {})
  })
  await client.init()
  await client.connect(async (message: Record<string, unknown>, context: unknown) => {
    received.set(String(message.id), message)
    send({ type: 'event', name: 'request', data: { message: plain(message), context: plain(context) } })
    if (config.respond !== 'manual') {
      const response = defaultResponse(message)
      if (response) {
        try {
          await client.respond(response)
          send({ type: 'event', name: 'responded', data: { id: message.id, type: response.type } })
        } catch (error) {
          send({ type: 'event', name: 'respond-failed', data: { id: message.id, error: describeError(error) } })
        }
      }
    }
  })
  client.subscribeToPermissions?.(() => send({ type: 'event', name: 'permissions-updated', data: null }))
}

// A bare WalletConnect sign-client, for the proposals, requests and events that a Beacon client
// would never send but another dApp or wallet can.
async function startSignClient() {
  const SignClient = require('@walletconnect/sign-client').default
  client = await SignClient.init({
    ...config.walletConnect,
    storage: memoryKeyValueStorage(),
    telemetryEnabled: false,
    metadata: { name: config.name, description: config.name, url: config.origin ?? 'https://peer.example', icons: [] }
  })
  for (const event of ['session_proposal', 'session_request', 'session_update', 'session_event', 'session_delete', 'session_expire', 'proposal_expire']) {
    client.on(event, (data: unknown) => send({ type: 'event', name: event, data: plain(data) }))
  }
}
let approval: (() => Promise<unknown>) | undefined

function memoryKeyValueStorage() {
  const entries = new Map<string, unknown>()
  return {
    getKeys: async () => [...entries.keys()],
    getEntries: async () => [...entries.entries()],
    getItem: async (key: string) => entries.get(key),
    setItem: async (key: string, value: unknown) => { entries.set(key, value) },
    removeItem: async (key: string) => { entries.delete(key) }
  }
}

function defaultResponse(message: Record<string, unknown>) {
  const { BeaconMessageType, PermissionScope } = types
  if (message.type === BeaconMessageType.PermissionRequest) {
    return {
      type: BeaconMessageType.PermissionResponse,
      id: message.id,
      network: message.network,
      scopes: [PermissionScope.OPERATION_REQUEST, PermissionScope.SIGN],
      publicKey: account.publicKey
    }
  }
  if (message.type === BeaconMessageType.OperationRequest) {
    return { type: BeaconMessageType.OperationResponse, id: message.id, transactionHash: 'onvsLP3JFZia2mzZKWaFuFkWg2L5p3BDUhzh5Kr6CiDDN3rtQ1D' }
  }
  if (message.type === BeaconMessageType.SignPayloadRequest) {
    return {
      type: BeaconMessageType.SignPayloadResponse,
      id: message.id,
      signingType: message.signingType,
      signature: 'edsigtXomBKi5CTRf5cjATJWSyaRvhfYNHqSUGrn4SdbYRcGwQrUGjzEfQDTuqHhuA8b2d8NarZjz8TRf65WkpQmo423BtomS8Q'
    }
  }
  return undefined
}

const handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
  async start() {
    if (role === 'dapp') await startDApp()
    else if (role === 'wallet') await startWallet()
    else await startSignClient()
    return { sdkVersion: core.SDK_VERSION, beaconVersion: core.BEACON_VERSION }
  },
  /** What this lane's packages offer, so a check can report "not applicable" instead of failing. */
  async capabilities() {
    const wallet = require('@ecadlabs/beacon-wallet')
    return {
      walletConnectWallet: typeof wallet.WalletWalletConnectTransport === 'function',
      changeAccount: typeof wallet.WalletClient.prototype.changeAccount === 'function'
    }
  },
  /** Call a sign-client method. connect() keeps its approval for the approval command. */
  async signClient({ method, args }) {
    const result = await client[String(method)](args)
    if (typeof result?.approval === 'function') approval = result.approval
    if (typeof result?.acknowledged === 'function') await result.acknowledged()
    return plain(result)
  },
  async approval() {
    if (!approval) throw new Error('No connect() call is waiting for approval')
    return plain(await approval())
  },
  async sessions() {
    return plain(client.session.getAll())
  },
  /** Let this sign-client send what its own checks refuse, as a hostile or broken peer can. */
  async skipValidation({ method }) {
    client.engine[String(method)] = async () => undefined
    return null
  },
  /** Call a client method. With background, return at once and report the outcome as an op event. */
  async call({ method, args, background: inBackground }) {
    const invoke = () => client[String(method)](...(Array.isArray(args) ? args : []))
    if (!inBackground) return plain(await invoke())
    const operation = nextOperation++
    const pending = Promise.resolve().then(invoke).then(
      (result: unknown) => send({ type: 'op', operation, result: plain(result) }),
      (error: unknown) => send({ type: 'op', operation, error: describeError(error) })
    )
    background.set(operation, pending)
    return { operation }
  },
  /** The dApp's pairing request for a transport, once PAIR_INIT has fired. */
  async pairing({ transport }) {
    const key = String(transport)
    const source = pairingSources[key]
    if (!source) throw new Error('No pairing data yet: PAIR_INIT has not fired')
    pairing[key] ??= source()
    // P2P gives the serialized request; WalletConnect gives an object with the pairing URI.
    return plain(await pairing[key])
  },
  async addPeer({ pairing: serialized }) {
    const peer = await new core.Serializer().deserialize(String(serialized))
    await client.addPeer(peer)
    return plain(peer)
  },
  async addWalletConnectPeer({ uri }) {
    await client.addPeer({ type: 'walletconnect-pairing-request', id: String(uri), name: 'dApp', publicKey: String(uri), version: '3', uri: String(uri) })
    return null
  },
  async respond({ message }) {
    await client.respond(message)
    return null
  },
  /** Wallet: answer requests itself (auto) or leave them to respond and approve (manual). */
  async setRespond({ mode }) {
    config.respond = mode === 'manual' ? 'manual' : 'auto'
    return null
  },
  /** Wallet: approve a request it was shown earlier, as the auto mode would have. */
  async approve({ id }) {
    const message = received.get(String(id))
    const response = message && defaultResponse(message)
    if (!response) throw new Error('No request with ID ' + String(id) + ' can be approved')
    await client.respond(response)
    return null
  },
  async windowEvent({ type, count }) {
    for (let index = 0; index < Number(count ?? 1); index++) page.dispatchEvent(new Event(String(type)))
    return null
  },
  async storage() {
    return Object.fromEntries(store)
  },
  async setStorage({ key, value }) {
    if (value === null || value === undefined) localStorage.removeItem(String(key))
    else localStorage.setItem(String(key), String(value))
    return null
  },
  async diagnostics() {
    return { blocked: guard.blocked, uncaught, log: logLines.slice(-400), console: consoleLines.slice(-200) }
  },
  async logMatches({ pattern }) {
    const expression = new RegExp(String(pattern))
    return [...logLines, ...consoleLines].filter(line => expression.test(line)).slice(-50)
  }
}

process.on('message', async (raw: unknown) => {
  const { id, command, args } = raw as { id: number; command: string; args?: Record<string, unknown> }
  try {
    const handler = handlers[command]
    if (!handler) throw new Error('Unknown peer command: ' + command)
    send({ type: 'result', id, result: (await handler(args ?? {})) ?? null })
  } catch (error) {
    send({ type: 'result', id, error: describeError(error) })
  }
})
// Keep the process alive, as a page stays alive, but tell the parent: the runner reports each as a finding.
const reportUncaught = (line: string) => { uncaught.push(line); send({ type: 'uncaught', text: line }) }
process.on('unhandledRejection', reason => reportUncaught(describeUncaught('unhandled rejection', reason)))
process.on('uncaughtException', error => reportUncaught(describeUncaught('uncaught exception', error)))
process.on('disconnect', () => process.exit(0))
send({ type: 'ready' })
