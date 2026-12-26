// Interoperability scenarios: the dApp and the wallet may come from different lanes. Every
// scenario runs on the local relays. A scenario that injects a fault also checks, from the
// record of the relay or the peer, that the fault happened: a pass cannot come from a fault that was never
// applied.
import { interopNotApplicable, type InteropSpec } from '../../../scripts/beacon-verdict.ts'
import { failedSends, filterUseProblems } from '../support/http-record.ts'
import { sleep, type Peer } from '../support/peers.ts'
import type { RelayGroup } from '../support/matrix-relay.ts'
import type { WcRelayRecord } from '../support/wc-relay.ts'
import {
  failed, firstAccount, nodes, operationRequest, paced, pairP2P, pairWalletConnect, request, settle, sign, signRequest, verdict, walletConnectUri,
  type CheckOutcome, type Environment, type RelayCheck
} from './scenario.ts'

/**
 * What each scenario needs, and which scenarios fail when a released version is paired with
 * itself. The verdict works out from the lane names whether a scenario must run; what the SDK
 * under test says about itself is not enough.
 *
 * `failsOnRelease` names the side whose version decides the failure, the lanes that show it
 * on that side, and the problems the scenario then reports, as exact text. With such a lane on
 * that side the scenario must fail in exactly that way: another failure fails the pairing, and
 * a pass means the record is out of date. `remote` is listed where the patched build keeps the
 * behaviour of 4.9.0-ecad.
 *
 * `uncaughtOnRelease` does the same for an error that a released version leaves unhandled in
 * its own process while the scenario passes. With such a lane on that side exactly that error
 * must occur. With any other lane it is a finding, as every uncaught error is.
 */
export const interopSpecs: readonly InteropSpec[] = [
  { id: 'p2p.session' },
  { id: 'p2p.restart-both' },
  { id: 'p2p.relay-loss-during-request' },
  {
    id: 'p2p.relay-loss-before-ack',
    uncaughtOnRelease: {
      side: 'wallet',
      lanes: ['historical', 'stable'],
      errors: ['Wallet: unhandled rejection: TypeError: fetch failed'],
      note: 'A 4.8.x wallet does not wait for its acknowledgement to be sent, and nothing handles the failure when the relay is gone. 4.9.0-ecad and later log it.'
    }
  },
  {
    id: 'p2p.duplicate-delivery',
    failsOnRelease: {
      side: 'wallet',
      lanes: ['historical'],
      problems: ['the wallet application was shown 2 requests for one sign request: sign_payload_request, sign_payload_request'],
      note: 'A 4.8.4 wallet shows its application a request again when the relay delivers it a second time after the answer. 4.8.5 and later show it once.'
    }
  },
  { id: 'p2p.out-of-order' },
  { id: 'p2p.two-dapps' },
  { id: 'p2p.upgrade-dapp-in-place', needs: 'older-dapp' },
  { id: 'p2p.upgrade-wallet-in-place', needs: 'older-wallet' },
  { id: 'p2p.disconnect-during-request' },
  {
    id: 'p2p.disconnect-ends-open-request',
    failsOnRelease: {
      side: 'dapp',
      lanes: ['historical', 'stable', 'candidate', 'remote'],
      problems: ['the open request was still pending twenty seconds after the wallet disconnected'],
      note: 'The dApp reports CHANNEL_CLOSED but does not end the open request. Every version does this.'
    }
  },
  { id: 'p2p.stale-pairing' },
  { id: 'wc.session', needs: 'walletconnect-wallet' },
  { id: 'wc.relay-loss-during-request', needs: 'walletconnect-wallet' },
  { id: 'wc.duplicate-delivery', needs: 'walletconnect-wallet' },
  { id: 'wc.expired-pairing', needs: 'walletconnect-wallet' },
  {
    id: 'wc.plain-wallet',
    failsOnRelease: {
      side: 'dapp',
      lanes: ['historical', 'stable'],
      problems: ['an unmatched acknowledgement was delivered'],
      note: 'A 4.8.x dApp accepts a WalletConnect acknowledgement that names no request. 4.9.0-ecad and later ignore it. No Beacon wallet code takes part: the wallet is a bare sign-client, loaded from the wallet lane\'s installation.'
    }
  }
]

const noWalletConnect: CheckOutcome = { status: 'not-applicable', detail: interopNotApplicable['walletconnect-wallet'] }
const noPreviousDapp: CheckOutcome = { status: 'not-applicable', detail: interopNotApplicable['older-dapp'] }
const noPreviousWallet: CheckOutcome = { status: 'not-applicable', detail: interopNotApplicable['older-wallet'] }
// WalletConnect tags of a session request and of its response.
const requestTag = 1108
const responseTag = 1109
const signature = 'edsigtXomBKi5CTRf5cjATJWSyaRvhfYNHqSUGrn4SdbYRcGwQrUGjzEfQDTuqHhuA8b2d8NarZjz8TRf65WkpQmo423BtomS8Q'
const requestTypes = (wallet: Peer, since: number) => wallet.events.slice(since).filter(event => event.name === 'request').map(event => event.data.message.type as string)
const userOfNextLogin = (group: RelayGroup, known: readonly (string | undefined)[]) =>
  group.world.log.find(record => record.endpoint === '/login' && record.status === 200 && !known.includes(record.user))?.user

async function p2p(environment: Environment, relays = 2) {
  const group = await environment.matrix(relays)
  const walletStorage = environment.storage('wallet')
  const dappStorage = environment.storage('dapp')
  const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) }, { storageFile: walletStorage })
  const walletUser = userOfNextLogin(group, [])
  const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) }, { storageFile: dappStorage })
  const paired = await pairP2P(dapp, wallet)
  const dappUser = userOfNextLogin(group, [walletUser])
  return { group, wallet, dapp, paired, walletUser, dappUser, walletStorage, dappStorage }
}
async function walletConnect(environment: Environment) {
  const group = await environment.matrix(1)
  const relay = await environment.walletConnect()
  const config = { matrixNodes: nodes(group), walletConnect: { projectId: 'beacon-suite', relayUrl: relay.url } }
  const wallet = await environment.peer('wallet', 'Wallet', config)
  const supported = (await wallet.command('capabilities') as { walletConnectWallet: boolean }).walletConnectWallet
  const dapp = await environment.peer('dapp', 'dApp', config)
  return { group, relay, wallet, dapp, config, supported }
}
/** Send a request to a wallet in manual mode and return once the wallet application was shown it. */
async function pending(dapp: Peer, wallet: Peer, method = 'requestSignPayload', input: unknown = signRequest) {
  await wallet.command('setRespond', { mode: 'manual' })
  await paced(dapp)
  const since = wallet.mark()
  const outcome = await dapp.background(method, input)
  const shown = await wallet.waitFor('request', { since, timeoutMs: 20_000 })
  return { done: outcome.done, id: shown.message.id as string }
}

/** The wallet removes the dApp while a sign request is open. Both disconnect scenarios judge a part of what follows. */
async function disconnectDuringRequest(environment: Environment) {
  const { dapp, wallet, paired } = await p2p(environment)
  if (failed(paired)) return { pairing: 'pairing failed: ' + failed(paired) }
  const open = await pending(dapp, wallet)
  const peers = await wallet.call('getPeers') as { name: string }[]
  const since = dapp.mark()
  await wallet.call('removePeer', peers[0], true)
  const outcome = await settle(open.done, 20_000, 'sign request')
  return { dapp, wallet, outcome, closed: dapp.count('CHANNEL_CLOSED', undefined, since) }
}

const messageSend = '/rooms/{room}/send/m.room.message/{txn}'

/**
 * Every relay goes down for six seconds while a sign request is open, and the request must be
 * answered after they return. The relays go down either once the dApp has the wallet's
 * acknowledgement, or at once when the wallet application is shown the request: then the
 * acknowledgement is still on its way and its send fails.
 */
async function relayLoss(environment: Environment, moment: 'acknowledged' | 'before-acknowledgement'): Promise<CheckOutcome> {
  const { group, dapp, wallet, paired, walletUser } = await p2p(environment)
  if (failed(paired) || !walletUser) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
  // The relay's own record of the messages it has taken from the wallet.
  const taken = () => group.world.log.filter(record => record.user === walletUser && record.endpoint === messageSend && record.status === 200).length
  const sinceRequest = dapp.mark()
  const takenBefore = taken()
  const open = await pending(dapp, wallet)
  if (moment === 'acknowledged') await dapp.waitFor('ACKNOWLEDGE_RECEIVED', { since: sinceRequest, timeoutMs: 15_000 })
  const requestsBefore = group.world.log.length
  const downAt = Date.now()
  for (const relay of group.relays) relay.setDown(true)
  const acknowledgementsTaken = taken() - takenBefore
  await sleep(6_000)
  const servedWhileDown = group.world.log.length - requestsBefore
  const upAt = Date.now()
  for (const relay of group.relays) relay.setDown(false)
  await sleep(3_000)
  const approved = await wallet.command('approve', { id: open.id }, 45_000).then(() => undefined, error => String(error.message))
  const outcome = await settle(open.done, 60_000, 'sign request')
  // The wallet has nothing to send in that time but the acknowledgement: it answers only when told to.
  const sendsFailed = failedSends(wallet.http, downAt, upAt)
  const problems = relayLossProblems(moment, { acknowledgementsTaken, sendsFailed, servedWhileDown, approved, answer: outcome.result?.signature === signature ? undefined : failed(outcome) ?? 'no signature' })
  const next = await sign(dapp, 30_000).catch(error => ({ error: { name: 'Error', message: String(error) } }))
  await wallet.command('setRespond', { mode: 'auto' })
  return verdict(problems, { acknowledgementsTaken, sendsFailed, nextRequestWhileManual: failed(next) ?? 'answered' }, moment === 'acknowledged'
    ? 'A request that is open while every relay is down for six seconds is answered after the relays return'
    : 'A request whose acknowledgement is lost because every relay goes down is answered after the relays return')
}

/**
 * What is wrong after a relay loss. `acknowledgementsTaken` is the relay's count of wallet messages
 * it took for the request before it went down, `sendsFailed` the wallet's own count of messages it
 * could not send while the relays were down.
 */
export function relayLossProblems(moment: 'acknowledged' | 'before-acknowledgement', seen: { acknowledgementsTaken: number; sendsFailed: number; servedWhileDown: number; approved?: string | undefined; answer?: string | undefined }) {
  const problems: string[] = []
  // The case is the loss of the acknowledgement: a relay that took it first has not produced that case.
  if (moment === 'before-acknowledgement' && seen.acknowledgementsTaken !== 0) problems.push('the relays had taken the wallet\'s acknowledgement before they went down, so its loss was not exercised')
  else if (moment === 'before-acknowledgement' && seen.sendsFailed === 0) problems.push('the wallet tried to send no message while the relays were down, so the loss of its acknowledgement was not exercised')
  if (seen.servedWhileDown !== 0) problems.push('the relays served ' + seen.servedWhileDown + ' requests while they were down')
  if (seen.approved) problems.push('the wallet could not answer after the relays came back: ' + seen.approved)
  if (seen.answer) problems.push('the dApp did not get the answer: ' + seen.answer)
  return problems
}

/** What is wrong after a Matrix request and its two answers were each to be delivered twice. The delivery counts are the relay's, one per message. */
export function p2pDuplicateProblems(seen: { first?: string | undefined; requestDeliveries: readonly number[]; answerDeliveries: readonly number[]; shown: readonly string[]; successes: number; second?: string | undefined }) {
  const problems: string[] = []
  const sent = (deliveries: readonly number[], from: string) => deliveries.length === 0 ? 'no message from the ' + from : deliveries.length + ' messages from the ' + from + ', ' + deliveries.join(' and ') + ' times'
  if (seen.first) problems.push('signing failed: ' + seen.first)
  if (seen.requestDeliveries.join() !== '2') problems.push('the relay sent the wallet ' + sent(seen.requestDeliveries, 'dApp') + ' instead of the request twice')
  if (seen.answerDeliveries.join() !== '2,2') problems.push('the relay sent the dApp ' + sent(seen.answerDeliveries, 'wallet') + ' instead of the acknowledgement and the response twice each')
  if (seen.shown.length !== 1) problems.push('the wallet application was shown ' + seen.shown.length + ' requests for one sign request: ' + seen.shown.join(', '))
  if (seen.successes !== 1) problems.push('the dApp reported ' + seen.successes + ' responses for one sign request')
  if (seen.second) problems.push('signing after the repeated delivery failed: ' + seen.second)
  return problems
}

/** The same for WalletConnect: one request and one response, each to be delivered twice. */
export function wcDuplicateProblems(seen: { requestDeliveries: readonly number[]; responseDeliveries: readonly number[]; signed?: string | undefined; shown: readonly string[]; successes: number }) {
  const problems: string[] = []
  for (const problem of [deliveredTwice('the request to the wallet', seen.requestDeliveries), deliveredTwice('the response to the dApp', seen.responseDeliveries)]) if (problem) problems.push(problem)
  if (seen.signed) problems.push('signing failed: ' + seen.signed)
  if (seen.shown.length !== 1) problems.push('the wallet application was shown ' + seen.shown.length + ' requests for one sign request')
  if (seen.successes !== 1) problems.push('the dApp reported ' + seen.successes + ' responses for one sign request')
  return problems
}

/** For each message published with this tag: how often the relay sent it to the one other client on its topic. */
export function wcDeliveries(log: readonly WcRelayRecord[], tag: number) {
  return log.filter(record => record.method === 'irn_publish' && record.tag === tag)
    .map(published => log.filter(record => record.method === 'deliver' && record.message === published.message && record.clients === 1).length)
}
/** What is wrong when the relay was to deliver one message twice and `deliveries` is what it did. */
export function deliveredTwice(what: string, deliveries: readonly number[]) {
  if (deliveries.length === 1 && deliveries[0] === 2) return undefined
  return 'the relay did not deliver ' + what + ' twice: ' + (deliveries.length === 0 ? 'no such message passed it' : deliveries.length + ' messages, delivered ' + deliveries.join(' and ') + ' times')
}

export const interopScenarios: readonly RelayCheck[] = [
  {
    id: 'p2p.session',
    async run(environment) {
      const { dapp, wallet, paired } = await p2p(environment)
      const problems: string[] = []
      if (failed(paired)) problems.push('pairing failed: ' + failed(paired))
      const signed = await sign(dapp)
      if (signed.result?.signature !== signature) problems.push('signing failed: ' + (failed(signed) ?? 'no signature'))
      const sent = await request(dapp, 'requestOperation', operationRequest)
      if (!sent.result?.transactionHash) problems.push('the operation request failed: ' + (failed(sent) ?? 'no hash'))
      const account = await dapp.call('getActiveAccount') as { address?: string } | null
      if (account?.address !== firstAccount.address) problems.push('the dApp holds account ' + account?.address)
      const permissions = await wallet.call('getPermissions') as unknown[]
      if (permissions.length !== 1) problems.push('the wallet holds ' + permissions.length + ' permissions')
      return verdict(problems, { acknowledgements: dapp.count('ACKNOWLEDGE_RECEIVED') }, 'Pairing, permission, sign and operation requests work over Matrix')
    }
  },
  {
    id: 'p2p.restart-both',
    async run(environment) {
      const { group, dapp, wallet, paired, walletStorage, dappStorage } = await p2p(environment)
      if (failed(paired)) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      const before = await sign(dapp)
      await dapp.kill()
      await wallet.kill()
      const config = { matrixNodes: nodes(group) }
      await environment.peer('wallet', 'Wallet', config, { storageFile: walletStorage })
      const reloaded = await environment.peer('dapp', 'dApp', config, { storageFile: dappStorage })
      const after = await sign(reloaded, 45_000)
      const problems: string[] = []
      if (failed(before)) problems.push('signing before the restart failed: ' + failed(before))
      if (failed(after)) problems.push('signing after both sides restarted failed: ' + failed(after))
      return verdict(problems, { pairingEventsAfterRestart: reloaded.count('PAIR_INIT') }, 'After both processes restart on their stored state, the dApp signs without pairing again')
    }
  },
  { id: 'p2p.relay-loss-during-request', run: environment => relayLoss(environment, 'acknowledged') },
  { id: 'p2p.relay-loss-before-ack', run: environment => relayLoss(environment, 'before-acknowledgement') },
  {
    id: 'p2p.duplicate-delivery',
    async run(environment) {
      const { group, dapp, wallet, paired, walletUser, dappUser } = await p2p(environment)
      if (failed(paired) || !walletUser || !dappUser) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      const since = wallet.mark()
      const dappSince = dapp.mark()
      const from = group.world.deliveries.length
      const first = await sign(dapp)
      // Only what the other side sent: a client without a sync filter also gets its own messages back.
      const toWallet = group.world.replayReceived(walletUser, from)
      const toDapp = group.world.replayReceived(dappUser, from)
      await sleep(3_000)
      const counts = (events: readonly string[], user: string) => events.map(event => group.world.deliveryCount(event, user))
      const requestDeliveries = counts(toWallet, walletUser)
      const answerDeliveries = counts(toDapp, dappUser)
      const shown = requestTypes(wallet, since)
      const successes = dapp.count('SIGN_REQUEST_SUCCESS', undefined, dappSince)
      const second = await sign(dapp)
      const problems = p2pDuplicateProblems({ first: failed(first), requestDeliveries, answerDeliveries, shown, successes, second: failed(second) })
      return verdict(problems, { requestDeliveries, answerDeliveries, shown, successes }, 'A request and its response that the relay delivers twice are handled once')
    }
  },
  {
    id: 'p2p.out-of-order',
    async run(environment) {
      const { group, dapp, wallet, paired, walletUser } = await p2p(environment)
      if (failed(paired) || !walletUser) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      await sleep(6_500)
      const since = wallet.mark()
      group.world.hold(walletUser)
      const signing = await dapp.background('requestSignPayload', signRequest)
      await sleep(700)
      const sending = await dapp.background('requestOperation', operationRequest)
      await sleep(1_500)
      const held = group.world.user(walletUser).held?.length ?? 0
      group.world.release(walletUser, 'reversed')
      const signed = await settle(signing.done, 30_000, 'sign request')
      const sent = await settle(sending.done, 30_000, 'operation request')
      const shown = requestTypes(wallet, since)
      const problems: string[] = []
      if (held !== 2) problems.push('the relay held ' + held + ' messages instead of two')
      else if (shown.join() !== 'operation_request,sign_payload_request') problems.push('the wallet was shown ' + (shown.join(', ') || 'nothing') + ' instead of the operation request first')
      if (signed.result?.signature !== signature) problems.push('the sign request got: ' + (failed(signed) ?? JSON.stringify(signed.result).slice(0, 120)))
      if (!sent.result?.transactionHash) problems.push('the operation request got: ' + (failed(sent) ?? JSON.stringify(sent.result).slice(0, 120)))
      return verdict(problems, { held, shown }, 'Two requests that reach the wallet in reverse order are each answered with their own response')
    }
  },
  {
    id: 'p2p.two-dapps',
    async run(environment) {
      const group = await environment.matrix(2)
      const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) })
      const first = await environment.peer('dapp', 'dApp A', { matrixNodes: nodes(group) })
      const second = await environment.peer('dapp', 'dApp B', { matrixNodes: nodes(group) })
      const problems: string[] = []
      for (const [name, dapp] of [['dApp A', first], ['dApp B', second]] as const) {
        const paired = await pairP2P(dapp, wallet)
        if (failed(paired)) problems.push('pairing ' + name + ' failed: ' + failed(paired))
      }
      const marks = [first.mark(), second.mark()]
      const [signedFirst, signedSecond] = await Promise.all([sign(first), sign(second)])
      if (failed(signedFirst)) problems.push('dApp A could not sign: ' + failed(signedFirst))
      if (failed(signedSecond)) problems.push('dApp B could not sign: ' + failed(signedSecond))
      await sleep(1_000)
      const successes = [first.count('SIGN_REQUEST_SUCCESS', undefined, marks[0]), second.count('SIGN_REQUEST_SUCCESS', undefined, marks[1])]
      if (successes.join() !== '1,1') problems.push('the dApps saw ' + successes.join(' and ') + ' sign responses')
      const senders = new Set((await wallet.call('getPermissions') as { senderId: string }[]).map(row => row.senderId))
      if (senders.size !== 2) problems.push('the wallet holds permissions for ' + senders.size + ' senders')
      return verdict(problems, { successes }, 'Two dApps paired with one wallet each get their own responses')
    }
  },
  {
    id: 'p2p.upgrade-dapp-in-place',
    async run(environment) {
      if (!environment.lanes.previous || environment.lanes.previous === environment.lanes.dapp) return noPreviousDapp
      const group = await environment.matrix(2)
      const storageFile = environment.storage('dapp')
      const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) })
      const old = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) }, { lane: 'previous', storageFile })
      const paired = await pairP2P(old, wallet)
      const before = await sign(old)
      await old.kill()
      const upgraded = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) }, { storageFile })
      const account = await upgraded.call('getActiveAccount') as { address?: string } | null
      const after = await sign(upgraded, 45_000)
      const sent = await request(upgraded, 'requestOperation', operationRequest, 30_000)
      const problems: string[] = []
      if (failed(paired) || failed(before)) problems.push('the older dApp could not pair and sign: ' + (failed(paired) ?? failed(before)))
      if (account?.address !== firstAccount.address) problems.push('the upgraded dApp does not find the stored account')
      if (failed(after)) problems.push('the upgraded dApp cannot sign on the stored pairing: ' + failed(after))
      if (failed(sent)) problems.push('the upgraded dApp cannot send an operation request: ' + failed(sent))
      return verdict(problems, { pairingEventsAfterUpgrade: upgraded.count('PAIR_INIT') }, 'A dApp upgraded on the storage of the older version keeps its account and pairing')
    }
  },
  {
    id: 'p2p.upgrade-wallet-in-place',
    async run(environment) {
      if (!environment.lanes.previous || environment.lanes.previous === environment.lanes.wallet) return noPreviousWallet
      const group = await environment.matrix(2)
      const storageFile = environment.storage('wallet')
      const old = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) }, { lane: 'previous', storageFile })
      const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) })
      const paired = await pairP2P(dapp, old)
      const before = await sign(dapp)
      const rowsBefore = (await old.call('getPermissions') as unknown[]).length
      await old.kill()
      const upgraded = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) }, { storageFile })
      const rowsAfter = (await upgraded.call('getPermissions') as unknown[]).length
      const peers = (await upgraded.call('getPeers') as unknown[]).length
      const after = await sign(dapp, 45_000)
      const problems: string[] = []
      if (failed(paired) || failed(before)) problems.push('the older wallet could not pair and sign: ' + (failed(paired) ?? failed(before)))
      if (rowsBefore !== 1 || rowsAfter !== 1) problems.push('the wallet held ' + rowsBefore + ' permissions before and ' + rowsAfter + ' after the upgrade')
      if (peers !== 1) problems.push('the upgraded wallet lists ' + peers + ' peers')
      if (failed(after)) problems.push('the dApp cannot sign with the upgraded wallet: ' + failed(after))
      return verdict(problems, { rowsBefore, rowsAfter, peers }, 'A wallet upgraded on the storage of the older version keeps its peer and permission and answers the dApp')
    }
  },
  {
    id: 'p2p.disconnect-during-request',
    async run(environment) {
      const flow = await disconnectDuringRequest(environment)
      if (flow.pairing !== undefined) return { status: 'fail', detail: flow.pairing }
      const { dapp, wallet, closed } = flow
      await wallet.command('setRespond', { mode: 'auto' })
      await sleep(6_500)
      // A dApp that still believes it is paired never starts a new pairing: say so instead of throwing.
      const again = await pairP2P(dapp, wallet).catch(error => ({ error: { name: 'Error', message: error instanceof Error ? error.message : String(error) } }))
      const problems: string[] = []
      if (closed === 0) problems.push('the dApp was not told that the channel closed')
      if (failed(again)) problems.push('pairing again failed: ' + failed(again))
      else {
        const signed = await sign(dapp)
        if (failed(signed)) problems.push('signing after pairing again failed: ' + failed(signed))
      }
      return verdict(problems, { channelClosedEvents: closed }, 'When the wallet disconnects during an open request, the dApp is told that the channel closed and can pair and sign again')
    }
  },
  {
    id: 'p2p.disconnect-ends-open-request',
    async run(environment) {
      const flow = await disconnectDuringRequest(environment)
      if (flow.pairing !== undefined) return { status: 'fail', detail: flow.pairing }
      const { outcome } = flow
      const problems: string[] = []
      if (outcome.result) problems.push('the request was answered although the wallet removed the dApp')
      else if (outcome.error?.name === 'Timeout') problems.push('the open request was still pending twenty seconds after the wallet disconnected')
      return verdict(problems, { openRequest: failed(outcome) }, 'When the wallet disconnects during an open request, the request ends with an error')
    }
  },
  {
    id: 'p2p.stale-pairing',
    async run(environment) {
      const group = await environment.matrix(2)
      const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) })
      const gone = await environment.peer('dapp', 'Closed dApp', { matrixNodes: nodes(group) })
      void await gone.background('requestPermissions')
      await gone.waitFor('PAIR_INIT')
      const pairing = await gone.command('pairing', { transport: 'p2p' })
      await gone.kill()
      const started = Date.now()
      const added = await Promise.race([
        wallet.command('addPeer', { pairing }, 30_000).then(() => 'added', error => 'refused: ' + String(error.message).slice(0, 160)),
        sleep(8_000).then(() => 'still pending after 8 seconds')
      ])
      const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group) })
      const paired = await pairP2P(dapp, wallet)
      const signed = await sign(dapp)
      // How long the wallet waits for the absent dApp is recorded, not judged: what matters is
      // that the wallet keeps working for others meanwhile.
      const problems: string[] = []
      if (failed(paired)) problems.push('a new dApp could not pair afterwards: ' + failed(paired))
      else if (failed(signed)) problems.push('a new dApp could not sign afterwards: ' + failed(signed))
      return verdict(problems, { stalePairing: added, ms: Date.now() - started }, 'A pairing request whose dApp is gone does not block the wallet, and a new dApp pairs afterwards')
    }
  },
  {
    id: 'wc.session',
    async run(environment) {
      const { dapp, wallet, supported } = await walletConnect(environment)
      if (!supported) return noWalletConnect
      const problems: string[] = []
      const paired = await pairWalletConnect(dapp, wallet)
      if (failed(paired)) problems.push('pairing failed: ' + failed(paired))
      const signed = await sign(dapp)
      if (signed.result?.signature !== signature) problems.push('signing failed: ' + (failed(signed) ?? 'no signature'))
      // A 4.8.x dApp counts its WalletConnect pairing twice against its own request limit.
      await sleep(6_000)
      const sent = await request(dapp, 'requestOperation', operationRequest)
      if (!sent.result?.transactionHash) problems.push('the operation request failed: ' + (failed(sent) ?? 'no hash'))
      return verdict(problems, { acknowledgements: dapp.count('ACKNOWLEDGE_RECEIVED') }, 'Pairing, permission, sign and operation requests work over WalletConnect')
    }
  },
  {
    id: 'wc.relay-loss-during-request',
    async run(environment) {
      const { dapp, wallet, relay, supported } = await walletConnect(environment)
      if (!supported) return noWalletConnect
      const paired = await pairWalletConnect(dapp, wallet)
      if (failed(paired)) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      const open = await pending(dapp, wallet)
      relay.drop(true)
      await sleep(5_000)
      const connectionsWhileDown = relay.connections()
      relay.restore()
      await sleep(8_000)
      const approved = await wallet.command('approve', { id: open.id }, 45_000).then(() => undefined, error => String(error.message))
      const outcome = await settle(open.done, 60_000, 'sign request')
      const problems: string[] = []
      if (connectionsWhileDown !== 0) problems.push('the relay kept ' + connectionsWhileDown + ' connections while it was down')
      if (approved) problems.push('the wallet could not answer after the relay came back: ' + approved)
      if (outcome.result?.signature !== signature) problems.push('the dApp did not get the answer: ' + (failed(outcome) ?? 'no signature'))
      return verdict(problems, { connectionsAfter: relay.connections() }, 'A request that is open while the WalletConnect relay is down for five seconds is answered after it returns')
    }
  },
  {
    id: 'wc.duplicate-delivery',
    async run(environment) {
      const { dapp, wallet, relay, supported } = await walletConnect(environment)
      if (!supported) return noWalletConnect
      const paired = await pairWalletConnect(dapp, wallet)
      if (failed(paired)) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      const since = wallet.mark()
      const dappSince = dapp.mark()
      const from = relay.log.length
      relay.duplicates = 1
      const signed = await sign(dapp)
      await sleep(1_500)
      relay.duplicates = 0
      const during = relay.log.slice(from)
      const requestDeliveries = wcDeliveries(during, requestTag)
      const responseDeliveries = wcDeliveries(during, responseTag)
      const shown = requestTypes(wallet, since)
      const successes = dapp.count('SIGN_REQUEST_SUCCESS', undefined, dappSince)
      const problems = wcDuplicateProblems({ requestDeliveries, responseDeliveries, signed: failed(signed), shown, successes })
      return verdict(problems, { requestDeliveries, responseDeliveries, shown, successes }, 'A WalletConnect request and response that the relay delivers twice are handled once')
    }
  },
  {
    id: 'wc.expired-pairing',
    async run(environment) {
      const { dapp, wallet, supported } = await walletConnect(environment)
      if (!supported) return noWalletConnect
      void await dapp.background('requestPermissions')
      await dapp.waitFor('PAIR_INIT')
      const uri = await walletConnectUri(dapp)
      if (!uri || !/expiryTimestamp=\d+/.test(uri)) return { status: 'fail', detail: 'The pairing URI carries no expiry: ' + String(uri).slice(0, 80) }
      const expired = uri.replace(/expiryTimestamp=\d+/, 'expiryTimestamp=' + (Math.floor(Date.now() / 1000) - 600))
      const since = wallet.mark()
      const added = await Promise.race([
        wallet.command('addWalletConnectPeer', { uri: expired }, 20_000).then(() => 'accepted', error => 'refused: ' + String(error.message).slice(0, 200)),
        sleep(15_000).then(() => 'still pending')
      ])
      await sleep(1_500)
      const shown = requestTypes(wallet, since)
      const problems: string[] = []
      if (!added.startsWith('refused')) problems.push('an expired pairing URI was ' + added)
      if (shown.length > 0) problems.push('an expired pairing showed the wallet application a ' + shown.join(', '))
      return verdict(problems, { expired: added }, 'A pairing URI past its expiry is refused and shows the wallet application nothing')
    }
  },
  {
    id: 'wc.plain-wallet',
    async run(environment) {
      const group = await environment.matrix(1)
      const relay = await environment.walletConnect()
      const config = { projectId: 'beacon-suite', relayUrl: relay.url }
      const wallet = await environment.peer('walletconnect', 'Plain wallet', { walletConnect: config }, { lane: 'wallet' })
      const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group), walletConnect: config })
      await paced(dapp)
      const permission = await dapp.background('requestPermissions')
      await dapp.waitFor('PAIR_INIT')
      await wallet.command('signClient', { method: 'pair', args: { uri: await walletConnectUri(dapp) } })
      const proposed = await wallet.waitFor('session_proposal')
      const required = proposed.params.requiredNamespaces?.tezos ?? {}
      const optional = proposed.params.optionalNamespaces?.tezos ?? {}
      const chainId = required.chains?.[0] ?? 'tezos:mainnet'
      const approved = await wallet.command('signClient', {
        method: 'approve',
        args: {
          id: proposed.id,
          namespaces: { tezos: { accounts: [chainId + ':' + firstAccount.address], methods: required.methods ?? [], events: [...new Set([...(required.events ?? []), ...(optional.events ?? [])])] } },
          sessionProperties: { algo: 'ed25519', address: firstAccount.address, pubkey: firstAccount.publicKey }
        }
      }) as { topic: string }
      const paired = await settle(permission.done, 25_000, 'permission request')
      const problems: string[] = []
      if (failed(paired)) problems.push('pairing with a plain WalletConnect wallet failed: ' + failed(paired))
      await paced(dapp)
      const since = wallet.mark()
      const dappSince = dapp.mark()
      const signing = await dapp.background('requestSignPayload', signRequest)
      const incoming = await wallet.waitFor('session_request', { since, timeoutMs: 15_000 })
      const extra = Object.keys(incoming.params.request.params).filter(key => key !== 'account' && key !== 'payload')
      // A wallet that never agreed to matched acknowledgements sends the old kind; the dApp must ignore it.
      await wallet.command('signClient', { method: 'emit', args: { topic: approved.topic, chainId, event: { name: 'requestAcknowledged', data: { id: 'wallet-side-id' } } } })
        .catch(() => undefined)
      await sleep(500)
      await wallet.command('signClient', { method: 'respond', args: { topic: approved.topic, response: { id: incoming.id, jsonrpc: '2.0', result: { signature } } } })
      const signed = await settle(signing.done, 15_000, 'sign request')
      if (signed.result?.signature !== signature) problems.push('signing failed: ' + (failed(signed) ?? 'no signature'))
      if (extra.length > 0) problems.push('the request to a plain wallet carries extra parameters: ' + extra.join(', '))
      const acknowledgements = dapp.count('ACKNOWLEDGE_RECEIVED', undefined, dappSince)
      if (acknowledgements !== 0) problems.push('an unmatched acknowledgement was delivered')
      return verdict(problems, { proposedProperties: proposed.params.sessionProperties, extraRequestParameters: extra, acknowledgements },
        'A Beacon dApp pairs and signs with a WalletConnect wallet that knows nothing of Beacon\'s acknowledgement convention, and sends it no extra parameters')
    }
  }
]

/** The default relays of the SDK. Only the public smoke may reach them. */
export const publicRelayHosts = Array.from({ length: 8 }, (_unused, index) => 'beacon-node-' + (index + 1) + '.octez.io')

/**
 * One pairing and one signature over the public Matrix relays, to see the patched client work
 * against the real homeserver. It shares those relays with wallet runs, so the runner takes the run lock.
 */
export const publicSmoke: RelayCheck = {
  id: 'public.p2p-smoke',
  publicHosts: publicRelayHosts,
  async run(environment) {
    const wallet = await environment.peer('wallet', 'Harness smoke wallet', { allowHosts: publicRelayHosts })
    const dapp = await environment.peer('dapp', 'Harness smoke dApp', { allowHosts: publicRelayHosts })
    const paired = await pairP2P(dapp, wallet, 90_000)
    const signed = failed(paired) ? paired : await sign(dapp, 60_000)
    const problems: string[] = []
    if (failed(paired)) problems.push('pairing failed: ' + failed(paired))
    else if (signed.result?.signature !== signature) problems.push('signing failed: ' + (failed(signed) ?? 'no signature'))
    const observed: Record<string, unknown> = {}
    for (const [name, peer] of [['dapp', dapp], ['wallet', wallet]] as const) {
      const blocked = peer.refused.map(entry => entry.host)
      const unfiltered = await peer.command('logMatches', { pattern: 'syncing without a filter' }) as string[]
      observed[name] = { blockedHosts: [...new Set(blocked)], filterRefused: unfiltered.length }
      if (unfiltered.length > 0) problems.push('the relay refused the sync filter of the ' + name)
      problems.push(...filterUseProblems(name === 'dapp' ? 'dApp' : name, peer.http))
    }
    return verdict(problems, observed, 'A dApp and a wallet pair and sign over the public Matrix relays, with the sync filter in use')
  }
}

