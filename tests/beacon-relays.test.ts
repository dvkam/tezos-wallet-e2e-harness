import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import https from 'node:https'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { blake2b } from 'blakejs'
import nacl from 'tweetnacl'
import { wcDeliveries } from '../e2e/beacon/checks/interop.ts'
import { eventAllowed, pickFields, startRelays, validBeaconLogin } from '../e2e/beacon/support/matrix-relay.ts'
import { installNetGuard } from '../e2e/beacon/support/net-guard.ts'
import { createLocalCertificate } from '../e2e/beacon/support/tls.ts'
import { startWcRelay } from '../e2e/beacon/support/wc-relay.ts'

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const keys = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7))
const other = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9))
const localpart = (pair: nacl.SignKeyPair) => hex(blake2b(pair.publicKey, undefined, 32))
const password = (pair: nacl.SignKeyPair, seconds: number) =>
  'ed:' + hex(nacl.sign.detached(blake2b(Buffer.from('login:' + Math.floor(seconds / 300)), undefined, 32), pair.secretKey)) + ':' + hex(pair.publicKey)

test('the Matrix filter helpers follow the specification', () => {
  const message = { type: 'm.room.message', sender: '@a:x' }
  assert.equal(eventAllowed(message, undefined), true)
  assert.equal(eventAllowed(message, { types: ['m.room.*'] }), true)
  assert.equal(eventAllowed(message, { types: ['m.room.member'] }), false)
  assert.equal(eventAllowed(message, { not_types: ['*'] }), false)
  assert.equal(eventAllowed(message, { types: ['m.room.message'], not_senders: ['@a:x'] }), false)
  assert.equal(eventAllowed(message, { senders: ['@b:x'] }), false)
  assert.deepEqual(pickFields({ type: 't', content: { body: 'b', extra: 1 }, unsigned: { age: 1 } }, ['type', 'content.body', 'missing']), { type: 't', content: { body: 'b' } })
})

test('the relay login accepts the Beacon signature for the current window only', () => {
  const now = 1_800_000_000
  assert.equal(validBeaconLogin(localpart(keys), password(keys, now), now), true)
  assert.equal(validBeaconLogin(localpart(keys), password(keys, now - 300), now), true)
  assert.equal(validBeaconLogin(localpart(keys), password(keys, now - 3600), now), false)
  assert.equal(validBeaconLogin(localpart(other), password(keys, now), now), false)
  assert.equal(validBeaconLogin(localpart(keys), 'ed:00:' + hex(keys.publicKey), now), false)
  assert.equal(validBeaconLogin(localpart(keys), 'password', now), false)
})

test('the Matrix relay serves both prefixes, filters sync and applies its faults', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'beacon-relay-test-'))
  const tls = await createLocalCertificate(directory)
  const group = await startRelays({ count: 2, tls })
  const call = (relay: number, method: string, url: string, body?: unknown, token?: string) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const request = https.request({ host: '127.0.0.1', port: group.relays[relay]!.port, path: url, method, ca: tls.cert, servername: 'localhost',
        headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString()
          let parsed: unknown = text
          try { parsed = JSON.parse(text) } catch { /* keep the text */ }
          resolve({ status: response.statusCode ?? 0, body: parsed })
        })
      })
      request.on('error', reject)
      request.end(body ? JSON.stringify(body) : undefined)
    })
  const login = async (relay: number, pair: nacl.SignKeyPair, prefix: string) => {
    const info = await call(relay, 'GET', '/_synapse/client/beacon/info')
    return call(relay, 'POST', '/_matrix/client/' + prefix + '/login', { type: 'm.login.password', identifier: { type: 'm.id.user', user: localpart(pair) }, password: password(pair, info.body.timestamp), device_id: 'd' })
  }
  try {
    const first = await login(0, keys, 'v3')
    const second = await login(1, other, 'r0')
    assert.equal(first.status, 200)
    assert.equal(first.body.user_id, '@' + localpart(keys) + ':' + group.relays[0]!.host)
    assert.equal(second.status, 200)
    assert.equal((await call(0, 'POST', '/_matrix/client/v3/login', { identifier: { user: localpart(keys) }, password: 'ed:00:00' })).status, 403)
    assert.equal((await call(0, 'GET', '/_matrix/client/v3/sync')).body.errcode, 'M_MISSING_TOKEN')
    assert.equal((await call(0, 'GET', '/_matrix/client/v3/sync', undefined, 'nope')).body.errcode, 'M_UNKNOWN_TOKEN')
    assert.equal((await call(0, 'GET', '/_matrix/client/v1/sync', undefined, first.body.access_token)).status, 404)

    const room = await call(0, 'POST', '/_matrix/client/v3/createRoom', { invite: [second.body.user_id], preset: 'public_chat' }, first.body.access_token)
    const invited = await call(1, 'GET', '/_matrix/client/r0/sync', undefined, second.body.access_token)
    const inviteEvents = invited.body.rooms.invite[room.body.room_id].invite_state.events as { type: string; sender: string; state_key: string }[]
    assert.equal(inviteEvents.at(-1)!.sender, first.body.user_id)
    assert.equal(inviteEvents.at(-1)!.state_key, second.body.user_id)
    assert.equal((await call(1, 'POST', '/_matrix/client/r0/rooms/' + encodeURIComponent(room.body.room_id) + '/join', {}, second.body.access_token)).status, 200)
    const send = (text: string) => call(0, 'PUT', '/_matrix/client/v3/rooms/' + encodeURIComponent(room.body.room_id) + '/send/m.room.message/' + text, { msgtype: 'm.text', body: text }, first.body.access_token)
    await send('one')

    // The sender's filter drops its own message; the receiver gets it with the listed fields only.
    const filter = { presence: { not_types: ['*'] }, account_data: { not_types: ['*'] }, room: { timeline: { types: ['m.room.message'], not_senders: [first.body.user_id] }, state: { types: ['m.room.member'] }, ephemeral: { not_types: ['*'] } }, event_fields: ['type', 'content', 'sender'] }
    const uploaded = await call(0, 'POST', '/_matrix/client/v3/user/' + encodeURIComponent(first.body.user_id) + '/filter', filter, first.body.access_token)
    assert.equal(uploaded.status, 200)
    const own = await call(0, 'GET', '/_matrix/client/v3/sync?filter=' + uploaded.body.filter_id, undefined, first.body.access_token)
    assert.deepEqual(own.body.rooms.join[room.body.room_id].timeline.events, [])
    assert.ok(own.body.rooms.join[room.body.room_id].state.events.some((event: { type: string }) => event.type === 'm.room.member'))
    assert.equal(own.body.presence, undefined)
    const received = await call(1, 'GET', '/_matrix/client/r0/sync?since=' + invited.body.next_batch, undefined, second.body.access_token)
    const timeline = received.body.rooms.join[room.body.room_id].timeline.events as { type: string; content: { body?: string } }[]
    assert.deepEqual(timeline.filter(event => event.type === 'm.room.message').map(event => event.content.body), ['one'])
    assert.equal((await call(0, 'GET', '/_matrix/client/v3/sync?filter=99', undefined, first.body.access_token)).body.errcode, 'M_INVALID_PARAM')
    assert.equal((await call(0, 'POST', '/_matrix/client/v3/user/' + encodeURIComponent(second.body.user_id) + '/filter', filter, first.body.access_token)).status, 403)

    // A replayed batch carries the same message again; held messages are released newest first.
    group.world.replayLastBatch(second.body.user_id)
    const replayed = await call(1, 'GET', '/_matrix/client/r0/sync?since=' + received.body.next_batch, undefined, second.body.access_token)
    assert.deepEqual(replayed.body.rooms.join[room.body.room_id].timeline.events.map((event: { content: { body: string } }) => event.content.body), ['one'])
    // The relay counts each delivery, and on request repeats only what someone else sent.
    const one = group.world.deliveries.find(delivery => delivery.to === second.body.user_id)!
    assert.deepEqual({ sender: one.sender, count: group.world.deliveryCount(one.event, second.body.user_id) }, { sender: first.body.user_id, count: 2 })
    const unfiltered = await call(0, 'GET', '/_matrix/client/v3/sync', undefined, first.body.access_token)
    assert.deepEqual(unfiltered.body.rooms.join[room.body.room_id].timeline.events.filter((event: { type: string }) => event.type === 'm.room.message').map((event: { content: { body: string } }) => event.content.body), ['one'])
    assert.equal(group.world.deliveryCount(one.event, first.body.user_id), 1)
    assert.deepEqual(group.world.replayReceived(first.body.user_id, 0), [], 'a message must not be repeated to its own sender')
    assert.deepEqual(group.world.replayReceived(second.body.user_id, 0), [one.event])
    assert.deepEqual(group.world.replayReceived(second.body.user_id, group.world.deliveries.length), [])
    assert.deepEqual(group.world.replayReceived(second.body.user_id, 0), [one.event])
    const again = await call(1, 'GET', '/_matrix/client/r0/sync?since=' + replayed.body.next_batch, undefined, second.body.access_token)
    assert.deepEqual(again.body.rooms.join[room.body.room_id].timeline.events.map((event: { content: { body: string } }) => event.content.body), ['one'])
    assert.equal(group.world.deliveryCount(one.event, second.body.user_id), 3)
    group.world.hold(second.body.user_id)
    await send('two')
    await send('three')
    const held = await call(1, 'GET', '/_matrix/client/r0/sync?since=' + replayed.body.next_batch, undefined, second.body.access_token)
    assert.equal(held.body.rooms.join[room.body.room_id], undefined)
    group.world.release(second.body.user_id, 'reversed')
    const released = await call(1, 'GET', '/_matrix/client/r0/sync?since=' + held.body.next_batch, undefined, second.body.access_token)
    assert.deepEqual(released.body.rooms.join[room.body.room_id].timeline.events.map((event: { content: { body: string } }) => event.content.body), ['three', 'two'])

    group.relays[0]!.faults.login = { status: 429, body: { errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 } }
    assert.equal((await login(0, keys, 'v3')).body.retry_after_ms, 1000)
    group.world.expireTokens()
    assert.equal((await call(1, 'GET', '/_matrix/client/r0/sync', undefined, second.body.access_token)).body.errcode, 'M_UNKNOWN_TOKEN')
    group.faultFirstProbed(1, 'garbage')
    assert.equal(typeof (await call(1, 'GET', '/_synapse/client/beacon/info')).body, 'string')
    assert.equal((await call(1, 'GET', '/_synapse/client/beacon/info')).status, 200)
    assert.equal(typeof (await call(0, 'GET', '/_synapse/client/beacon/info')).body.timestamp, 'number')
    group.relays[0]!.setDown(true)
    await assert.rejects(call(0, 'GET', '/_synapse/client/beacon/info'))
    group.relays[0]!.setDown(false)
    assert.equal((await call(0, 'GET', '/_synapse/client/beacon/info')).status, 200)
    assert.deepEqual([...new Set(group.world.requests({ endpoint: '/login' }).map(record => record.prefix))].sort(), ['r0', 'v3'])
  } finally {
    await group.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('the WalletConnect relay routes by topic, keeps a mailbox and can hold, repeat and drop', async () => {
  const relay = await startWcRelay()
  const connect = async () => {
    const socket = new WebSocket(relay.url)
    const messages: any[] = []
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      messages.push(message)
      if (message.method === 'irn_subscription') socket.send(JSON.stringify({ id: message.id, jsonrpc: '2.0', result: true }))
    })
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject) })
    let id = 0
    const call = async (method: string, params: Record<string, unknown>) => {
      const request = String(++id)
      socket.send(JSON.stringify({ id: request, jsonrpc: '2.0', method, params }))
      for (let attempt = 0; attempt < 100; attempt++) {
        const answer = messages.find(message => message.id === request)
        if (answer) return answer
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('no answer to ' + method)
    }
    const delivered = () => messages.filter(message => message.method === 'irn_subscription').map(message => message.params.data.message as string)
    return { socket, call, delivered }
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 80))
  try {
    const sender = await connect()
    const receiver = await connect()
    assert.equal((await sender.call('irn_publish', { topic: 't', message: 'early', ttl: 300, tag: 1100 })).result, true)
    assert.equal(typeof (await receiver.call('irn_subscribe', { topic: 't' })).result, 'string')
    await sender.call('irn_publish', { topic: 't', message: 'live', ttl: 300, tag: 1100 })
    await sender.call('irn_publish', { topic: 'other', message: 'elsewhere', ttl: 300, tag: 1100 })
    await settle()
    assert.deepEqual(receiver.delivered(), ['early', 'live'])
    assert.deepEqual(sender.delivered(), [])
    relay.duplicates = 1
    await sender.call('irn_publish', { topic: 't', message: 'twice', ttl: 300, tag: 1100 })
    relay.duplicates = 0
    // The publisher listens on the topic too, as both sides of a session do. It must not get its own messages back.
    await sender.call('irn_subscribe', { topic: 't' })
    relay.hold()
    await sender.call('irn_publish', { topic: 't', message: 'a', ttl: 300, tag: 1100 })
    await sender.call('irn_publish', { topic: 't', message: 'b', ttl: 300, tag: 1100 })
    await settle()
    assert.deepEqual(receiver.delivered(), ['early', 'live', 'twice', 'twice'])
    relay.release('reversed')
    await settle()
    assert.deepEqual(receiver.delivered().slice(-2), ['b', 'a'])
    assert.deepEqual(sender.delivered(), [], 'release() echoed held messages to their publisher')
    assert.equal((await receiver.call('irn_unknown', {})).error.code, -32601)
    const fetched = (await sender.call('irn_batchFetchMessages', { topics: ['other'] })).result.messages as Record<string, unknown>[]
    assert.deepEqual(fetched.map(message => [message.message, Object.keys(message).sort().join()]), [['elsewhere', 'message,publishedAt,tag,topic']])
    assert.equal(relay.connections(), 2)
    relay.drop(true)
    await settle()
    assert.equal(relay.connections(), 0)
    await assert.rejects(connect())
    relay.restore()
    const again = await connect()
    assert.equal(relay.connections(), 1)
    again.socket.close()
    assert.ok(relay.log.some(record => record.method === 'irn_publish' && record.tag === 1100))
    // Each record names its message, so a publish can be followed to its deliveries.
    const digest = (message: string) => createHash('sha256').update(message).digest('hex').slice(0, 16)
    const records = (method: string, message: string) => relay.log.filter(record => record.method === method && record.message === digest(message))
    assert.equal(records('irn_publish', 'twice').length, 1)
    assert.deepEqual(records('deliver', 'twice').map(record => record.clients), [1, 1])
    assert.equal(records('acknowledged', 'twice').length, 2)
    assert.deepEqual(records('deliver', 'early').map(record => record.clients), [0, 1])
    assert.deepEqual(records('deliver', 'elsewhere').map(record => record.clients), [0])
    assert.deepEqual(wcDeliveries(relay.log, 1100), [1, 1, 0, 2, 1, 1])
  } finally {
    await relay.close()
  }
})

test('the net guard lets through only the hosts on its allow list, and reports each refusal', () => {
  const reported: unknown[] = []
  const guard = installNetGuard(['127.0.0.2'], connection => reported.push(connection))
  try {
    // A closed port on an allowed loopback address: the attempt reaches the system and stays on this machine.
    const allowed = net.connect({ host: '127.0.0.2', port: 9 })
    allowed.on('error', () => undefined)
    allowed.destroy()
    assert.deepEqual(guard.blocked, [])
    const refused = net.connect({ host: '127.0.0.3', port: 9 })
    refused.on('error', () => undefined)
    net.connect(9, 'relay.example').on('error', () => undefined)
    assert.deepEqual(guard.blocked, [{ host: '127.0.0.3', port: 9 }, { host: 'relay.example', port: 9 }])
    assert.deepEqual(reported, guard.blocked)
  } finally {
    guard.restore()
  }
  // After restore() nothing is recorded any more.
  const after = net.connect({ host: '127.0.0.3', port: 9 })
  after.on('error', () => undefined)
  after.destroy()
  assert.equal(guard.blocked.length, 2)
})

test('the net guard refuses and records connections that leave the machine', async () => {
  const server = net.createServer(socket => socket.end('ok'))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const guard = installNetGuard()
  try {
    const attempt = (options: net.NetConnectOpts) => new Promise<string>(resolve => {
      const socket = net.connect(options)
      socket.on('data', data => resolve(String(data)))
      socket.on('error', error => resolve((error as NodeJS.ErrnoException).code ?? 'error'))
    })
    assert.equal(await attempt({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port }), 'ok')
    assert.equal(await attempt({ host: 'relay.example', port: 443 }), 'ECONNREFUSED')
    assert.equal(await attempt({ host: '203.0.113.9', port: 8448 }), 'ECONNREFUSED')
    assert.deepEqual(guard.blocked, [{ host: 'relay.example', port: 443 }, { host: '203.0.113.9', port: 8448 }])
  } finally {
    guard.restore()
    await new Promise(resolve => server.close(resolve))
  }
})
