// A local Matrix relay for Beacon P2P tests. It serves the client-server endpoints the SDK
// uses, under both the r0 and the v3 prefix, plus the Beacon relay's /_synapse/client/beacon/info
// probe and its signature login. Several relays share one world, like the federated Octez relays.
// Every request is logged, and each relay has fault switches the tests flip at run time.
import { randomBytes } from 'node:crypto'
import https from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { blake2b } from 'blakejs'
import nacl from 'tweetnacl'

export type MatrixEvent = {
  type: string
  sender: string
  content: Record<string, unknown>
  state_key?: string
  event_id: string
  origin_server_ts: number
  room_id: string
  stream: number
}

type EventFilter = { types?: string[]; not_types?: string[]; senders?: string[]; not_senders?: string[] }
export type SyncFilter = {
  event_fields?: string[]
  account_data?: EventFilter
  presence?: EventFilter
  room?: { account_data?: EventFilter; ephemeral?: EventFilter; state?: EventFilter; timeline?: EventFilter }
}

type Room = { id: string; events: MatrixEvent[]; state: Map<string, MatrixEvent> }
type User = {
  id: string
  filters: Map<string, SyncFilter>
  waiters: Set<() => void>
  lastBatch: MatrixEvent[]
  replay: MatrixEvent[] | undefined
  held: MatrixEvent[] | undefined
}

export type DeliveryRecord = { at: number; to: string; sender: string; event: string }

export type RequestRecord = {
  at: number
  relay: string
  method: string
  path: string
  prefix: 'r0' | 'v3' | 'synapse' | 'other'
  endpoint: string
  user?: string
  status: number
  filter?: string
  errcode?: string
}

export type InfoFault = 'ok' | 'reset' | 'http500' | 'garbage' | { stallMs: number } | { timestampSkewSeconds: number }
export type LoginFault = 'ok' | { status: number; body: Record<string, unknown>; headers?: Record<string, string> }

export type RelayFaults = {
  /** Applied to /_synapse/client/beacon/info. */
  info: InfoFault
  /** Applied to /login. */
  login: LoginFault
  /** Every connection is destroyed, as when the relay is gone. */
  down: boolean
  /** Filter uploads fail with this status. */
  filterUploadStatus: number | undefined
}

const stateKeyOf = (type: string, stateKey: string) => type + '\u0000' + stateKey
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

function matchesType(type: string, patterns: readonly string[]) {
  return patterns.some(pattern => pattern.endsWith('*') ? type.startsWith(pattern.slice(0, -1)) : type === pattern)
}

/** Matrix EventFilter matching, as in the client-server specification. */
export function eventAllowed(event: { type: string; sender: string }, filter: EventFilter | undefined) {
  if (!filter) return true
  if (filter.not_types && matchesType(event.type, filter.not_types)) return false
  if (filter.types && !matchesType(event.type, filter.types)) return false
  if (filter.not_senders?.includes(event.sender)) return false
  if (filter.senders && !filter.senders.includes(event.sender)) return false
  return true
}

/** Keep only the listed top-level and dotted fields, as event_fields does. */
export function pickFields(event: Record<string, unknown>, fields: readonly string[] | undefined) {
  if (!fields) return event
  const result: Record<string, unknown> = {}
  for (const field of fields) {
    const parts = field.split('.')
    let source: unknown = event
    let target = result
    for (const [index, part] of parts.entries()) {
      if (source === null || typeof source !== 'object' || !(part in source)) break
      const value = (source as Record<string, unknown>)[part]
      if (index === parts.length - 1) target[part] = value
      else {
        target[part] = target[part] ?? {}
        target = target[part] as Record<string, unknown>
        source = value
      }
    }
  }
  return result
}

/**
 * The shared state behind every relay: users, rooms and one event stream.
 * `stripInviteStateWithEventFields` models a server that applies event_fields to the invite
 * event before it reads the stripped room state from `unsigned`, so the invite arrives alone.
 */
export class MatrixWorld {
  readonly users = new Map<string, User>()
  readonly tokens = new Map<string, string>()
  readonly rooms = new Map<string, Room>()
  readonly log: RequestRecord[] = []
  /** Every timeline message as it was sent to a user. The relay cannot read a message; sender and event ID tell them apart. */
  readonly deliveries: DeliveryRecord[] = []
  readonly started = Date.now()
  stream = 100
  stripInviteStateWithEventFields = false
  /** Extra sections a real homeserver sends and Beacon does not read. */
  noise = true

  user(id: string): User {
    let user = this.users.get(id)
    if (!user) {
      user = { id, filters: new Map(), waiters: new Set(), lastBatch: [], replay: undefined, held: undefined }
      this.users.set(id, user)
    }
    return user
  }

  membership(room: Room, userId: string) {
    return room.state.get(stateKeyOf('m.room.member', userId))?.content.membership as string | undefined
  }

  members(room: Room, membership: string) {
    return [...room.state.values()]
      .filter(event => event.type === 'm.room.member' && event.content.membership === membership)
      .map(event => event.state_key!)
  }

  addEvent(room: Room, input: { type: string; sender: string; content: Record<string, unknown>; stateKey?: string; eventId?: string }) {
    const event: MatrixEvent = {
      type: input.type,
      sender: input.sender,
      content: input.content,
      ...(input.stateKey === undefined ? {} : { state_key: input.stateKey }),
      event_id: input.eventId ?? '$' + randomBytes(32).toString('base64url'),
      origin_server_ts: Date.now(),
      room_id: room.id,
      stream: ++this.stream
    }
    room.events.push(event)
    if (input.stateKey !== undefined) room.state.set(stateKeyOf(input.type, input.stateKey), event)
    this.wake([...this.members(room, 'join'), ...this.members(room, 'invite')])
    return event
  }

  wake(userIds: readonly string[]) {
    for (const id of userIds) {
      const user = this.users.get(id)
      if (!user) continue
      const waiters = [...user.waiters]
      user.waiters.clear()
      for (const wake of waiters) wake()
    }
  }

  /** Invalidate every access token: the next request answers M_UNKNOWN_TOKEN. */
  expireTokens() {
    this.tokens.clear()
    this.wake([...this.users.keys()])
  }

  /** Forget uploaded filters: a sync that names one answers M_INVALID_PARAM. */
  forgetFilters() {
    for (const user of this.users.values()) user.filters.clear()
    this.wake([...this.users.keys()])
  }

  /** Deliver the last non-empty timeline batch of this user once more, with the same event IDs. */
  replayLastBatch(userId: string) {
    const user = this.user(userId)
    user.replay = [...user.lastBatch]
    this.wake([userId])
  }

  /**
   * Deliver once more, with the same event IDs, every message from someone else that this user
   * was sent since `from`, an index into `deliveries`. Returns the event IDs. A client without a
   * sync filter also receives its own messages; those are not repeated.
   */
  replayReceived(userId: string, from: number) {
    const ids = [...new Set(this.deliveries.slice(from).filter(delivery => delivery.to === userId && delivery.sender !== userId).map(delivery => delivery.event))]
    const user = this.user(userId)
    user.replay = [...this.rooms.values()].flatMap(room => room.events).filter(event => ids.includes(event.event_id))
    this.wake([userId])
    return ids
  }

  /** How often the relay sent this event to this user. */
  deliveryCount(eventId: string, userId: string) {
    return this.deliveries.filter(delivery => delivery.event === eventId && delivery.to === userId).length
  }

  /** Hold this user's incoming messages until release() is called. */
  hold(userId: string) {
    this.user(userId).held = []
  }

  /** Release held messages in one batch, in the order sent or newest first. */
  release(userId: string, order: 'sent' | 'reversed') {
    const user = this.user(userId)
    const held = user.held ?? []
    user.held = undefined
    user.replay = order === 'reversed' ? [...held].reverse() : held
    this.wake([userId])
  }

  requests(filter: Partial<Pick<RequestRecord, 'relay' | 'endpoint' | 'method' | 'user'>> = {}) {
    return this.log.filter(record =>
      (filter.relay === undefined || record.relay === filter.relay) &&
      (filter.endpoint === undefined || record.endpoint === filter.endpoint) &&
      (filter.method === undefined || record.method === filter.method) &&
      (filter.user === undefined || record.user === filter.user))
  }
}

function wireEvent(event: MatrixEvent, fields: readonly string[] | undefined) {
  const full: Record<string, unknown> = {
    type: event.type,
    sender: event.sender,
    content: event.content,
    ...(event.state_key === undefined ? {} : { state_key: event.state_key }),
    event_id: event.event_id,
    origin_server_ts: event.origin_server_ts,
    unsigned: { age: Math.max(0, Date.now() - event.origin_server_ts), membership: 'join' }
  }
  return pickFields(full, fields)
}

function buildSync(world: MatrixWorld, user: User, since: number | undefined, filter: SyncFilter | undefined) {
  const fields = filter?.event_fields
  const join: Record<string, unknown> = {}
  const invite: Record<string, unknown> = {}
  const delivered: MatrixEvent[] = []
  const replay = user.replay
  user.replay = undefined
  for (const room of world.rooms.values()) {
    const own = room.state.get(stateKeyOf('m.room.member', user.id))
    const membership = own?.content.membership
    if (membership === 'invite' && own && (since === undefined || own.stream > since)) {
      const stripped = [...room.state.values()]
        .filter(event => event !== own && ['m.room.create', 'm.room.join_rules', 'm.room.member'].includes(event.type))
        .map(event => ({ type: event.type, sender: event.sender, content: event.content, state_key: event.state_key }))
      const inviteEvent = wireEvent(own, fields)
      invite[room.id] = {
        invite_state: { events: fields && world.stripInviteStateWithEventFields ? [inviteEvent] : [...stripped, inviteEvent] }
      }
    }
    if (membership !== 'join' || !own) continue
    const newlyJoined = since === undefined || own.stream > since
    let raw = newlyJoined ? room.events.slice(-10) : room.events.filter(event => event.stream > (since ?? 0))
    if (user.held) {
      const incoming = raw.filter(event => event.type === 'm.room.message' && event.sender !== user.id)
      user.held.push(...incoming.filter(event => !user.held!.includes(event)))
      raw = raw.filter(event => !incoming.includes(event))
    }
    const replayed = (replay ?? []).filter(event => event.room_id === room.id && !raw.includes(event))
    const timeline = [...replayed, ...raw].filter(event => eventAllowed(event, filter?.room?.timeline))
    const changed = [...room.state.values()].filter(event => newlyJoined || event.stream > (since ?? 0))
    const state = changed
      .filter(event => !timeline.includes(event))
      .filter(event => eventAllowed(event, filter?.room?.state))
    const ephemeral = world.noise && timeline.length > 0
      ? [{ type: 'm.receipt', sender: user.id, content: {} }].filter(event => eventAllowed(event, filter?.room?.ephemeral))
      : []
    const accountData = world.noise && newlyJoined
      ? [{ type: 'm.fully_read', sender: user.id, content: { event_id: own.event_id } }]
          .filter(event => eventAllowed(event, filter?.room?.account_data))
      : []
    if (!newlyJoined && timeline.length === 0 && state.length === 0) continue
    delivered.push(...timeline.filter(event => event.type === 'm.room.message'))
    for (const event of timeline) {
      if (event.type === 'm.room.message') world.deliveries.push({ at: Date.now() - world.started, to: user.id, sender: event.sender, event: event.event_id })
    }
    join[room.id] = {
      state: { events: state.map(event => wireEvent(event, fields)) },
      timeline: { events: timeline.map(event => wireEvent(event, fields)), limited: false, prev_batch: 's' + (since ?? 0) },
      ephemeral: { events: ephemeral.map(event => pickFields(event, fields)) },
      account_data: { events: accountData.map(event => pickFields(event, fields)) },
      unread_notifications: { notification_count: 0, highlight_count: 0 }
    }
  }
  if (delivered.length > 0) user.lastBatch = delivered
  const pushRules = { type: 'm.push_rules', sender: user.id, content: { global: {} } }
  const presence = { type: 'm.presence', sender: user.id, content: { presence: 'online' } }
  const initial = since === undefined
  return {
    next_batch: 's' + world.stream,
    ...(world.noise && initial && eventAllowed(pushRules, filter?.account_data)
      ? { account_data: { events: [pickFields(pushRules, fields)] } } : {}),
    ...(world.noise && initial && eventAllowed(presence, filter?.presence)
      ? { presence: { events: [pickFields(presence, fields)] } } : {}),
    device_one_time_keys_count: {},
    rooms: { join, invite, leave: {} },
    changed: Object.keys(join).length > 0 || Object.keys(invite).length > 0
  }
}

/** Check the Beacon relay password: ed:<signature>:<public key> over the five-minute login window. */
export function validBeaconLogin(userLocalpart: string, password: string, nowSeconds: number) {
  const [scheme, signatureHex, publicKeyHex] = password.split(':')
  if (scheme !== 'ed' || !signatureHex || !publicKeyHex) return false
  const publicKey = Buffer.from(publicKeyHex, 'hex')
  if (publicKey.length !== 32 || signatureHex.length !== 128 || hex(blake2b(publicKey, undefined, 32)) !== userLocalpart) return false
  const window = Math.floor(nowSeconds / 300)
  return [window, window - 1, window + 1].some(candidate =>
    nacl.sign.detached.verify(blake2b(Buffer.from('login:' + candidate), undefined, 32), Buffer.from(signatureHex, 'hex'), publicKey))
}

export type Relay = {
  /** The relay server name the SDK is configured with: localhost:<port>. */
  host: string
  port: number
  faults: RelayFaults
  /** Take the relay down (open connections are cut) or bring it back with its state. */
  setDown(down: boolean): void
  close(): Promise<void>
}

export type RelayGroup = {
  world: MatrixWorld
  relays: Relay[]
  /** The first `count` distinct relays probed get this info fault; later ones answer normally. */
  faultFirstProbed(count: number, fault: InfoFault): void
  close(): Promise<void>
}

export async function startRelays(options: {
  count: number
  tls: { key: string; cert: string }
  region?: string
  world?: MatrixWorld
}): Promise<RelayGroup> {
  const world = options.world ?? new MatrixWorld()
  const relays: Relay[] = []
  let firstProbed: { remaining: number; fault: InfoFault; chosen: Set<string> } | undefined

  const start = async (): Promise<Relay> => {
    const faults: RelayFaults = { info: 'ok', login: 'ok', down: false, filterUploadStatus: undefined }
    const sockets = new Set<Duplex>()
    const server = https.createServer({ key: options.tls.key, cert: options.tls.cert })
    let host = ''
    server.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    server.on('secureConnection', socket => { if (faults.down) socket.destroy() })
    server.on('request', (request, response) => {
      handle(request, response).catch(error => {
        if (!response.headersSent) reply(response, 500, { errcode: 'M_UNKNOWN', error: String(error) })
        else response.destroy()
      })
    })

    const record = (request: IncomingMessage, entry: Omit<RequestRecord, 'at' | 'relay' | 'method' | 'path'>) => {
      world.log.push({ at: Date.now() - world.started, relay: host, method: request.method ?? '', path: request.url ?? '', ...entry })
    }
    const reply = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      response.writeHead(status, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
        ...headers
      })
      response.end(text)
    }
    const readBody = async (request: IncomingMessage) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const text = Buffer.concat(chunks).toString('utf8')
      return text ? JSON.parse(text) as Record<string, unknown> : {}
    }

    async function handle(request: IncomingMessage, response: ServerResponse) {
      if (faults.down) { request.socket.destroy(); return }
      const url = new URL(request.url ?? '/', 'https://' + host)
      if (request.method === 'OPTIONS') { reply(response, 204, ''); return }
      if (url.pathname === '/_synapse/client/beacon/info') {
        let fault = faults.info
        if (firstProbed && (firstProbed.chosen.has(host) || firstProbed.remaining > 0)) {
          if (!firstProbed.chosen.has(host)) { firstProbed.chosen.add(host); firstProbed.remaining-- }
          fault = firstProbed.fault
        }
        const send = (skew = 0) => reply(response, 200, {
          region: options.region ?? 'region',
          known_servers: relays.map(relay => relay.host),
          timestamp: Date.now() / 1000 + skew
        })
        if (fault === 'reset') { record(request, { prefix: 'synapse', endpoint: '/beacon/info', status: 0 }); request.socket.destroy(); return }
        if (fault === 'http500') { record(request, { prefix: 'synapse', endpoint: '/beacon/info', status: 500 }); reply(response, 500, 'down'); return }
        if (fault === 'garbage') { record(request, { prefix: 'synapse', endpoint: '/beacon/info', status: 200, errcode: 'garbage' }); reply(response, 200, '<html>not a relay</html>'); return }
        record(request, { prefix: 'synapse', endpoint: '/beacon/info', status: 200 })
        if (typeof fault === 'object' && 'stallMs' in fault) { setTimeout(() => { if (!response.destroyed) send() }, fault.stallMs); return }
        send(typeof fault === 'object' && 'timestampSkewSeconds' in fault ? fault.timestampSkewSeconds : 0)
        return
      }
      const api = /^\/_matrix\/client\/(r0|v3)(\/.*)$/.exec(url.pathname)
      if (!api) {
        record(request, { prefix: 'other', endpoint: url.pathname, status: 404 })
        reply(response, 404, { errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' })
        return
      }
      const prefix = api[1] as 'r0' | 'v3'
      const endpoint = api[2]!
      const template = endpoint
        .replace(/^\/rooms\/[^/]+\/send\/([^/]+)\/.*$/, '/rooms/{room}/send/$1/{txn}')
        .replace(/^\/rooms\/[^/]+\//, '/rooms/{room}/')
        .replace(/^\/user\/[^/]+\/filter$/, '/user/{user}/filter')
      const fail = (status: number, errcode: string, error: string, user?: string, extra: Record<string, unknown> = {}) => {
        record(request, { prefix, endpoint: template, status, errcode, ...(user ? { user } : {}) })
        reply(response, status, { errcode, error, ...extra })
      }

      if (endpoint === '/login' && request.method === 'POST') {
        const body = await readBody(request)
        const localpart = String((body.identifier as { user?: unknown } | undefined)?.user ?? '')
        const userId = '@' + localpart + ':' + host
        if (faults.login !== 'ok') {
          const errcode = typeof faults.login.body.errcode === 'string' ? faults.login.body.errcode : undefined
          record(request, { prefix, endpoint: '/login', status: faults.login.status, user: userId, ...(errcode ? { errcode } : {}) })
          reply(response, faults.login.status, faults.login.body, faults.login.headers)
          return
        }
        if (!validBeaconLogin(localpart, String(body.password ?? ''), Date.now() / 1000)) {
          fail(403, 'M_FORBIDDEN', 'Invalid username or password', userId)
          return
        }
        const token = 'syt_' + randomBytes(24).toString('base64url')
        world.tokens.set(token, userId)
        world.user(userId)
        record(request, { prefix, endpoint: '/login', status: 200, user: userId })
        reply(response, 200, { user_id: userId, access_token: token, home_server: host, device_id: String(body.device_id ?? 'device') })
        return
      }

      const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
      const userId = token ? world.tokens.get(token) : undefined
      if (!userId) {
        fail(401, token ? 'M_UNKNOWN_TOKEN' : 'M_MISSING_TOKEN', token ? 'Invalid access token passed.' : 'Missing access token', undefined, { soft_logout: false })
        return
      }
      const user = world.user(userId)
      const ok = (body: unknown, extra: Partial<RequestRecord> = {}) => {
        record(request, { prefix, endpoint: template, status: 200, user: userId, ...extra })
        reply(response, 200, body)
      }

      if (endpoint === '/sync' && request.method === 'GET') {
        const filterId = url.searchParams.get('filter') ?? undefined
        const filter = filterId === undefined ? undefined : user.filters.get(filterId)
        if (filterId !== undefined && !filter) {
          fail(400, 'M_INVALID_PARAM', 'No such filter', userId)
          return
        }
        const sinceText = url.searchParams.get('since')
        const since = sinceText === null ? undefined : Number(/^s(\d+)$/.exec(sinceText)?.[1] ?? Number.NaN)
        if (since !== undefined && Number.isNaN(since)) { fail(400, 'M_INVALID_PARAM', 'Invalid since token', userId); return }
        const timeout = Math.min(Number(url.searchParams.get('timeout') ?? 0) || 0, 30_000)
        let result = buildSync(world, user, since, filter)
        if (!result.changed && timeout > 0) {
          await new Promise<void>(resolve => {
            const wake = () => { clearTimeout(timer); resolve() }
            const timer = setTimeout(() => { user.waiters.delete(wake); resolve() }, timeout)
            user.waiters.add(wake)
            response.on('close', () => { user.waiters.delete(wake); clearTimeout(timer); resolve() })
          })
          if (response.destroyed || faults.down) return
          if (world.tokens.get(token!) !== userId) { fail(401, 'M_UNKNOWN_TOKEN', 'Invalid access token passed.', userId, { soft_logout: false }); return }
          if (filterId !== undefined && !user.filters.has(filterId)) { fail(400, 'M_INVALID_PARAM', 'No such filter', userId); return }
          result = buildSync(world, user, since, filter)
        }
        const { changed: _changed, ...body } = result
        ok(body, filterId === undefined ? {} : { filter: filterId })
        return
      }
      if (/^\/user\/[^/]+\/filter$/.test(endpoint) && request.method === 'POST') {
        const body = await readBody(request)
        if (faults.filterUploadStatus) { fail(faults.filterUploadStatus, 'M_UNKNOWN', 'Filter upload refused', userId); return }
        if (decodeURIComponent(endpoint.split('/')[2]!) !== userId) { fail(403, 'M_FORBIDDEN', 'Cannot create filters for other users', userId); return }
        const id = String(user.filters.size + 1)
        user.filters.set(id, body as SyncFilter)
        ok({ filter_id: id })
        return
      }
      if (endpoint === '/createRoom' && request.method === 'POST') {
        const body = await readBody(request)
        const room: Room = { id: '!' + randomBytes(9).toString('base64url') + ':' + host, events: [], state: new Map() }
        world.rooms.set(room.id, room)
        world.addEvent(room, { type: 'm.room.create', sender: userId, stateKey: '', content: { creator: userId, room_version: String(body.room_version ?? '5') } })
        world.addEvent(room, { type: 'm.room.member', sender: userId, stateKey: userId, content: { membership: 'join' } })
        world.addEvent(room, { type: 'm.room.power_levels', sender: userId, stateKey: '', content: { users: { [userId]: 100 } } })
        world.addEvent(room, { type: 'm.room.join_rules', sender: userId, stateKey: '', content: { join_rule: body.preset === 'public_chat' ? 'public' : 'invite' } })
        world.addEvent(room, { type: 'm.room.history_visibility', sender: userId, stateKey: '', content: { history_visibility: 'shared' } })
        for (const invited of Array.isArray(body.invite) ? body.invite : []) {
          world.user(String(invited))
          world.addEvent(room, { type: 'm.room.member', sender: userId, stateKey: String(invited), content: { membership: 'invite', is_direct: true } })
        }
        ok({ room_id: room.id })
        return
      }
      if (endpoint === '/joined_rooms' && request.method === 'GET') {
        ok({ joined_rooms: [...world.rooms.values()].filter(room => world.membership(room, userId) === 'join').map(room => room.id) })
        return
      }
      const roomMatch = /^\/rooms\/([^/]+)\/(invite|join|send\/([^/]+)\/([^/]+))$/.exec(endpoint)
      const room = roomMatch ? world.rooms.get(decodeURIComponent(roomMatch[1]!)) : undefined
      if (roomMatch && !room) { fail(404, 'M_NOT_FOUND', 'Unknown room', userId); return }
      if (room && roomMatch![2] === 'invite' && request.method === 'POST') {
        const body = await readBody(request)
        if (world.membership(room, userId) !== 'join') { fail(403, 'M_FORBIDDEN', 'User not in room', userId); return }
        world.user(String(body.user_id))
        world.addEvent(room, { type: 'm.room.member', sender: userId, stateKey: String(body.user_id), content: { membership: 'invite' } })
        ok({})
        return
      }
      if (room && roomMatch![2] === 'join' && request.method === 'POST') {
        const membership = world.membership(room, userId)
        const joinRule = room.state.get(stateKeyOf('m.room.join_rules', ''))?.content.join_rule
        if (membership !== 'join' && membership !== 'invite' && joinRule !== 'public') { fail(403, 'M_FORBIDDEN', 'You are not invited to this room.', userId); return }
        if (membership !== 'join') world.addEvent(room, { type: 'm.room.member', sender: userId, stateKey: userId, content: { membership: 'join' } })
        ok({ room_id: room.id })
        return
      }
      if (room && roomMatch![3] && request.method === 'PUT') {
        const body = await readBody(request)
        if (world.membership(room, userId) !== 'join') { fail(403, 'M_FORBIDDEN', 'User not in room', userId); return }
        const event = world.addEvent(room, { type: decodeURIComponent(roomMatch![3]), sender: userId, content: body })
        ok({ event_id: event.event_id })
        return
      }
      fail(404, 'M_UNRECOGNIZED', 'Unrecognized request', userId)
    }

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    host = 'localhost:' + port
    return {
      host,
      port,
      faults,
      setDown(down) {
        faults.down = down
        if (down) for (const socket of sockets) socket.destroy()
      },
      close: () => new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      })
    }
  }

  for (let index = 0; index < options.count; index++) relays.push(await start())
  return {
    world,
    relays,
    faultFirstProbed(count, fault) { firstProbed = { remaining: count, fault, chosen: new Set() } },
    close: async () => { await Promise.all(relays.map(relay => relay.close())) }
  }
}
