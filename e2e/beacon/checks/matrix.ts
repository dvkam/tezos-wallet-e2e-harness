// Matrix transport checks. Two Beacon peers talk through the local relays; the relay log and
// the peers' events are the evidence.
import { sleep } from '../support/peers.ts'
import type { MatrixWorld, RequestRecord } from '../support/matrix-relay.ts'
import { failed, nodes, operationRequest, pairP2P, request, sign, verdict, type Environment, type RelayCheck } from './scenario.ts'

const logins = (log: readonly RequestRecord[], user: string, from: number) =>
  log.filter(record => record.endpoint === '/login' && record.user === user && record.at >= from)
const userOf = (log: readonly RequestRecord[], relayHostsOfPeer: (record: RequestRecord) => boolean) =>
  log.find(record => record.endpoint === '/login' && record.status === 200 && relayHostsOfPeer(record))?.user

/** Wait until this user logs in successfully after `from`, as the client does when it recovers. */
async function loggedInAgain(log: readonly RequestRecord[], user: string, from: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (logins(log, user, from).some(record => record.status === 200)) return true
    await sleep(250)
  }
  return false
}

/** Start a wallet and a dApp on `count` relays and pair them. */
async function pairedSession(environment: Environment, count: number) {
  const group = await environment.matrix(count)
  const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) })
  const walletUser = group.world.log.find(record => record.endpoint === '/login' && record.status === 200)?.user
  const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) })
  const paired = await pairP2P(dapp, wallet)
  const dappUser = userOf(group.world.log, record => record.user !== walletUser)
  return { group, wallet, dapp, paired, walletUser, dappUser }
}

/** Whether each peer uploaded a sync filter of its own and named it in a later /sync request. */
export function syncFilterProblems(world: Pick<MatrixWorld, 'log' | 'users'>, peers: readonly { name: string; user: string | undefined }[]) {
  const problems: string[] = []
  for (const { name, user } of peers) {
    const answered = world.log.filter(record => user !== undefined && record.user === user && record.status === 200)
    const upload = answered.find(record => record.endpoint === '/user/{user}/filter')
    if (!upload) problems.push('the ' + name + ' uploaded no sync filter')
    const own = user === undefined ? undefined : world.users.get(user)?.filters
    const used = answered.some(record => record.endpoint === '/sync' && record.filter !== undefined && own?.has(record.filter) && upload !== undefined && record.at >= upload.at)
    if (!used) problems.push('no /sync request of the ' + name + ' named its filter')
  }
  return problems
}

/** Relay discovery of one starting dApp against relays with a fault on the first ones it asks. */
async function discovery(environment: Environment, fault: Parameters<Awaited<ReturnType<Environment['matrix']>>['faultFirstProbed']>[1] | undefined) {
  const group = await environment.matrix(6)
  if (fault) group.faultFirstProbed(2, fault)
  const started = Date.now()
  const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) })
  const permission = await dapp.background('requestPermissions')
  await dapp.waitFor('PAIR_INIT')
  let pairingError: string | undefined
  await dapp.command('pairing', { transport: 'p2p' }, 25_000).catch(error => { pairingError = String(error.message) })
  const connectedAfterMs = Date.now() - started
  const login = group.world.log.find(record => record.endpoint === '/login' && record.status === 200)
  const probes = group.world.log.filter(record => record.endpoint === '/beacon/info' && (!login || record.at <= login.at))
  const faulted = new Set(fault ? probes.slice(0, 2).map(record => record.relay) : [])
  void permission
  return {
    pairingError,
    // Measured on the relay's clock, from the first probe to the login, so that slow process
    // start-up on a busy machine does not count as slow discovery.
    firstProbeToLoginMs: login && probes[0] ? login.at - probes[0].at : undefined,
    connectedAfterMs,
    loginRelay: login?.relay,
    relaysProbedBeforeLogin: new Set(probes.map(record => record.relay)).size,
    faultedRelays: [...faulted],
    probeTimes: probes.map(record => record.at - (probes[0]?.at ?? 0))
  }
}

export const matrixChecks: readonly RelayCheck[] = [
  {
    id: 'matrix.api-prefix',
    async run(environment) {
      const { group, dapp, paired } = await pairedSession(environment, 2)
      const signed = await sign(dapp)
      const client = group.world.log.filter(record => record.prefix === 'r0' || record.prefix === 'v3')
      const prefixes = [...new Set(client.map(record => record.prefix))]
      const problems: string[] = []
      if (failed(paired)) problems.push('pairing failed: ' + failed(paired))
      if (failed(signed)) problems.push('signing failed: ' + failed(signed))
      if (prefixes.length !== 1 || prefixes[0] !== 'v3') problems.push('client requests use ' + prefixes.join(' and '))
      const endpoints = [...new Set(client.map(record => record.method + ' ' + record.endpoint))].sort()
      for (const endpoint of ['POST /login', 'GET /sync', 'POST /createRoom', 'POST /rooms/{room}/join', 'PUT /rooms/{room}/send/m.room.message/{txn}']) {
        if (!endpoints.includes(endpoint)) problems.push('the flow never called ' + endpoint)
      }
      return verdict(problems, { prefixes, endpoints }, 'Login, sync, createRoom, join and send all use /_matrix/client/v3 and the flow completes')
    }
  },
  {
    id: 'matrix.relay-probe.two-first',
    async run(environment) {
      const observed = await discovery(environment, undefined)
      const problems: string[] = []
      if (observed.pairingError) problems.push('the dApp did not connect: ' + observed.pairingError)
      if (observed.relaysProbedBeforeLogin > 2) problems.push(observed.relaysProbedBeforeLogin + ' of 6 healthy relays were probed before login')
      return verdict(problems, observed, 'With six healthy relays in one region, two are probed before login')
    }
  },
  {
    id: 'matrix.relay-probe.dead-first',
    async run(environment) {
      const observed = await discovery(environment, 'reset')
      const problems: string[] = []
      if (observed.pairingError) problems.push('the dApp did not connect: ' + observed.pairingError)
      if (observed.loginRelay && observed.faultedRelays.includes(observed.loginRelay)) problems.push('the dApp logged in to a relay that never answered its probe')
      if (observed.firstProbeToLoginMs === undefined) problems.push('the dApp never logged in to a relay')
      else if (observed.firstProbeToLoginMs > 3_000) problems.push('login came ' + observed.firstProbeToLoginMs + ' ms after the first probe')
      return verdict(problems, observed, 'When the first two relays asked drop the connection, the dApp logs in to another relay within three seconds of its first probe')
    }
  },
  {
    id: 'matrix.relay-probe.slow-first',
    async run(environment) {
      const observed = await discovery(environment, { stallMs: 8_000 })
      const problems: string[] = []
      if (observed.pairingError) problems.push('the dApp did not connect: ' + observed.pairingError)
      if (observed.loginRelay && observed.faultedRelays.includes(observed.loginRelay)) problems.push('the dApp waited for a stalled relay')
      if (observed.firstProbeToLoginMs === undefined) problems.push('the dApp never logged in to a relay')
      else if (observed.firstProbeToLoginMs > 4_000) problems.push('login came ' + observed.firstProbeToLoginMs + ' ms after the first probe')
      return verdict(problems, observed, 'When the first two relays asked stay silent for eight seconds, the dApp widens the probe and logs in to another relay within four seconds of its first probe')
    }
  },
  {
    id: 'matrix.relay-probe.lying-first',
    async run(environment) {
      const observed = await discovery(environment, 'garbage')
      const problems: string[] = []
      if (observed.pairingError) problems.push('the dApp did not connect: ' + observed.pairingError)
      if (observed.loginRelay && observed.faultedRelays.includes(observed.loginRelay)) problems.push('the dApp logged in to a relay whose probe answer was not relay information')
      if (observed.firstProbeToLoginMs === undefined) problems.push('the dApp never logged in to a relay')
      else if (observed.firstProbeToLoginMs > 3_000) problems.push('login came ' + observed.firstProbeToLoginMs + ' ms after the first probe')
      return verdict(problems, observed, 'When the first two relays asked answer 200 with a body that is not relay information, the dApp logs in to another relay within three seconds of its first probe')
    }
  },
  {
    id: 'matrix.renewal.backoff',
    async run(environment) {
      const { group, dapp, paired, dappUser } = await pairedSession(environment, 2)
      if (failed(paired) || !dappUser) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      for (const relay of group.relays) relay.faults.login = { status: 500, body: { errcode: 'M_UNKNOWN', error: 'Internal server error' } }
      const from = Date.now() - group.world.started
      group.world.expireTokens()
      await sleep(28_000)
      const attempts = logins(group.world.log, dappUser, from).map(record => record.at - from)
      const gaps = attempts.slice(1).map((at, index) => at - attempts[index]!)
      for (const relay of group.relays) relay.faults.login = 'ok'
      const restored = Date.now() - group.world.started
      const loggedIn = await loggedInAgain(group.world.log, dappUser, restored, 40_000)
      const recovered = loggedIn ? await sign(dapp, 30_000) : { error: { name: 'Error', message: 'no successful login within 40 seconds' } }
      const problems: string[] = []
      if (attempts.length === 0) problems.push('the dApp never tried to renew its token')
      if (attempts.length > 4) problems.push(attempts.length + ' login attempts in 28 seconds')
      if (gaps.some(gap => gap < 4_000)) problems.push('login retried after ' + Math.min(...gaps) + ' ms')
      if (gaps.length >= 2 && gaps[1]! < gaps[0]! * 1.6) problems.push('the wait did not grow: ' + gaps.join(', ') + ' ms')
      if (failed(recovered)) problems.push('the session did not recover once login worked again: ' + failed(recovered))
      return verdict(problems, { attempts, gaps, recovered: !failed(recovered) }, 'Failed renewals wait about 5, then 10 seconds, and the session recovers when login works again')
    }
  },
  {
    id: 'matrix.renewal.retry-after',
    async run(environment) {
      const { group, dapp, paired, dappUser } = await pairedSession(environment, 2)
      if (failed(paired) || !dappUser) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      const waitMs = 14_000
      for (const relay of group.relays) relay.faults.login = { status: 429, body: { errcode: 'M_LIMIT_EXCEEDED', error: 'Too Many Requests', retry_after_ms: waitMs } }
      const from = Date.now() - group.world.started
      group.world.expireTokens()
      await sleep(3_000)
      // Focus, online and visibility events must not cut the wait short.
      for (const type of ['focus', 'online', 'visibilitychange']) await dapp.command('windowEvent', { type, count: 3 })
      await sleep(8_000)
      const early = logins(group.world.log, dappUser, from).map(record => record.at - from)
      for (const relay of group.relays) relay.faults.login = 'ok'
      const loggedIn = await loggedInAgain(group.world.log, dappUser, Date.now() - group.world.started, 30_000)
      const recovered = loggedIn ? await sign(dapp, 30_000) : { error: { name: 'Error', message: 'no successful login within 30 seconds' } }
      const all = logins(group.world.log, dappUser, from).map(record => record.at - from)
      const problems: string[] = []
      if (early.length === 0) problems.push('the dApp never tried to renew its token')
      if (early.length > 1) problems.push(early.length + ' logins within 11 seconds although the relay asked for a 14 second wait: at ' + early.join(', ') + ' ms')
      if (all.length >= 2 && all[1]! - all[0]! < waitMs - 500) problems.push('the next login came ' + (all[1]! - all[0]!) + ' ms after the 429')
      if (failed(recovered)) problems.push('the session did not recover after the wait: ' + failed(recovered))
      return verdict(problems, { loginsWithin11s: early, allLogins: all, recovered: !failed(recovered) }, 'After a 429 with retry_after_ms the dApp logs in again only after the wait, and wake events do not shorten it')
    }
  },
  {
    id: 'matrix.deactivation.stop',
    async run(environment) {
      const { group, dapp, paired, dappUser } = await pairedSession(environment, 2)
      if (failed(paired) || !dappUser) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      const seedKey = Object.keys(await dapp.command('storage') as Record<string, string>).find(key => key.endsWith('beacon:sdk-secret-seed'))
      const seedBefore = seedKey ? (await dapp.command('storage') as Record<string, string>)[seedKey] : undefined
      for (const relay of group.relays) relay.faults.login = { status: 403, body: { errcode: 'M_USER_DEACTIVATED', error: 'This account has been deactivated' } }
      const from = Date.now() - group.world.started
      const since = dapp.mark()
      group.world.expireTokens()
      await sleep(16_000)
      const attempts = logins(group.world.log, dappUser, from).map(record => record.at - from)
      const seedAfter = seedKey ? (await dapp.command('storage') as Record<string, string>)[seedKey] : undefined
      const statuses = dapp.events.slice(since).filter(event => event.name === 'TRANSPORT_STATUS_CHANGED').map(event => event.data?.status)
      const after = await sign(dapp, 8_000)
      const problems: string[] = []
      if (attempts.length === 0) problems.push('the dApp never tried to renew its token')
      if (attempts.length > 1) problems.push(attempts.length + ' login attempts after the account was deactivated')
      if (!seedKey || seedBefore === seedAfter) problems.push('no new SDK seed was stored for the next page load')
      if (!statuses.includes('NOT_CONNECTED')) problems.push('the transport did not report NOT_CONNECTED')
      if (!failed(after)) problems.push('a request after the deactivation was answered')
      return verdict(problems, { attempts, seedReplaced: seedBefore !== seedAfter, statuses, requestAfter: failed(after) },
        'After M_USER_DEACTIVATED the dApp stops logging in, stores a new seed for the next load and reports NOT_CONNECTED')
    }
  },
  {
    id: 'matrix.sync-filter.upload',
    async run(environment) {
      const { group, dapp, paired, walletUser, dappUser } = await pairedSession(environment, 2)
      const signed = await sign(dapp)
      const problems: string[] = []
      if (failed(paired)) problems.push('pairing failed: ' + failed(paired))
      if (failed(signed)) problems.push('signing failed: ' + failed(signed))
      problems.push(...syncFilterProblems(group.world, [{ name: 'wallet', user: walletUser }, { name: 'dApp', user: dappUser }]))
      const uploads = group.world.requests({ endpoint: '/user/{user}/filter' })
      const syncs = group.world.requests({ endpoint: '/sync' })
      const filtered = syncs.filter(record => record.filter !== undefined)
      const filter = dappUser ? [...(group.world.users.get(dappUser)?.filters.values() ?? [])][0] : undefined
      if (filter) {
        const timeline = filter.room?.timeline
        for (const type of ['m.room.create', 'm.room.member', 'm.room.message']) if (timeline?.types && !timeline.types.includes(type)) problems.push('the timeline filter drops ' + type)
        for (const type of ['m.room.create', 'm.room.member']) if (filter.room?.state?.types && !filter.room.state.types.includes(type)) problems.push('the state filter drops ' + type)
        for (const field of ['type', 'content', 'sender', 'state_key', 'origin_server_ts']) if (filter.event_fields && !filter.event_fields.includes(field)) problems.push('event_fields drops ' + field)
        if (dappUser && !timeline?.not_senders?.includes(dappUser)) problems.push('the dApp\'s own messages are not filtered out')
      }
      return verdict(problems, { uploads: uploads.length, syncs: syncs.length, filteredSyncs: filtered.length, filter },
        'Each peer uploads a filter after login, later /sync requests name it, and it keeps create, member and message events')
    }
  },
  {
    id: 'matrix.sync-filter.events-kept',
    async run(environment) {
      const problems: string[] = []
      const observed: Record<string, unknown> = {}
      // Two models of how a homeserver applies event_fields to invites: see MatrixWorld.
      for (const strip of [false, true]) {
        const label = strip ? 'invite-alone' : 'invite-with-room-state'
        const group = await environment.matrix(2)
        group.world.stripInviteStateWithEventFields = strip
        const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) })
        const dappStorage = environment.storage('dapp')
        const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) }, { storageFile: dappStorage })
        const steps: Record<string, string> = {}
        const step = async (name: string, action: () => Promise<{ error?: { name: string; message: string } }>) => {
          const outcome = await action()
          steps[name] = outcome.error ? outcome.error.name + ': ' + outcome.error.message : 'ok'
          if (outcome.error) problems.push(label + ': ' + name + ' failed: ' + steps[name])
        }
        await step('pair and permission', () => pairP2P(dapp, wallet))
        await step('sign', () => sign(dapp))
        await step('operation', () => request(dapp, 'requestOperation', operationRequest))
        group.world.expireTokens()
        await step('sign after token renewal', () => sign(dapp, 30_000))
        group.world.forgetFilters()
        await step('sign after the relay forgot the filters', () => sign(dapp, 30_000))
        await dapp.kill()
        const reloaded = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) }, { storageFile: dappStorage })
        await step('sign after a reload of the dApp', () => sign(reloaded, 30_000))
        await wallet.kill()
        await reloaded.kill()
        observed[label] = { steps, filteredSyncs: group.world.requests({ endpoint: '/sync' }).filter(record => record.filter !== undefined).length }
      }
      return verdict(problems, observed, 'Pairing, permission, sign and operation requests work with the relay applying the filter, after a token renewal, after the relay forgets the filter and after a reload')
    }
  }
]
