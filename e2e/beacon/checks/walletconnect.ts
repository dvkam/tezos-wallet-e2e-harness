// WalletConnect checks over the local relay. A bare sign-client plays the other side where the
// test needs a proposal, request or event that a Beacon client would not send.
import { sleep, type Peer } from '../support/peers.ts'
import type { WcRelay } from '../support/wc-relay.ts'
import {
  failed, firstAccount, nodes, operationRequest, paced, pairWalletConnect, secondAccount, settle, sign, signRequest, verdict, walletConnectUri,
  type CheckOutcome, type Environment, type RelayCheck
} from './scenario.ts'

const methods = ['tezos_getAccounts', 'tezos_send', 'tezos_sign']
const events = ['chainChanged', 'accountsChanged', 'requestAcknowledged']
const chain = (network: string) => 'tezos:' + network
// How long the dApp stays offline in wc.account-change.dapp-offline. sign-client stops waiting
// for the dApp after five minutes; BEACON_DAPP_ABSENCE_SECONDS=320 shows what happens then.
const absenceSeconds = Number(process.env.BEACON_DAPP_ABSENCE_SECONDS ?? 8)
// sign-client gives up a publish that the relay does not confirm after one minute. The pinned
// build then waits five more minutes for an answer from the dApp before the call fails.
const refusalLimitSeconds = 400

const noWalletTransport: CheckOutcome = { status: 'not-applicable', detail: 'This version has no WalletConnect transport in beacon-wallet' }

type Session = { topic: string; namespaces: { tezos?: { accounts: string[]; methods: string[]; events: string[] } }; sessionProperties?: Record<string, string> }
type Attempt = { session?: Session; rejection?: string; walletRequests: { id: string; type: string; network?: string; scopes?: string[] }[]; respondError?: string }

async function walletWithRelay(environment: Environment) {
  const group = await environment.matrix(1)
  const relay = await environment.walletConnect()
  const walletConnect = { projectId: 'beacon-suite', relayUrl: relay.url }
  const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group), walletConnect, respond: 'manual' })
  return { group, relay, wallet, walletConnect }
}
const hasWalletConnect = async (wallet: Peer) => (await wallet.command('capabilities') as { walletConnectWallet: boolean }).walletConnectWallet

/**
 * A dApp with a bare sign-client proposes a session; the Beacon wallet answers the permission
 * request it is shown with `answer`, or is not expected to be asked when `answer` is undefined.
 */
async function propose(environment: Environment, wallet: Peer, walletConnect: Record<string, string>, proposal: Record<string, unknown>,
  answer: { network: string; scopes: string[] } | undefined): Promise<Attempt & { dapp: Peer }> {
  const dapp = await environment.peer('walletconnect', 'Bare dApp', { walletConnect })
  const since = wallet.mark()
  const { uri } = await dapp.command('signClient', { method: 'connect', args: proposal }) as { uri: string }
  const approval = settleCommand(dapp, 'approval', 25_000)
  await wallet.command('addWalletConnectPeer', { uri })
  const attempt: Attempt = { walletRequests: [] }
  const shown = await wallet.waitFor('request', { since, timeoutMs: answer ? 15_000 : 4_000 }).catch(() => undefined)
  if (shown && answer) {
    await wallet.command('respond', {
      message: { type: 'permission_response', id: shown.message.id, network: { type: answer.network }, scopes: answer.scopes, publicKey: firstAccount.publicKey }
    }).catch(error => { attempt.respondError = String(error.detail?.name ?? error.name) + ': ' + String(error.detail?.message ?? error.message) })
  }
  const outcome = await (shown && !answer ? Promise.race([approval, sleep(3_000).then(() => ({ error: 'still pending' }))]) : approval)
  if ('result' in outcome) attempt.session = outcome.result as Session
  else attempt.rejection = outcome.error
  attempt.walletRequests = wallet.events.slice(since).filter(event => event.name === 'request')
    .map(event => ({ id: event.data.message.id, type: event.data.message.type, network: event.data.message.network?.type, scopes: event.data.message.scopes }))
  return { ...attempt, dapp }
}
const settleCommand = (peer: Peer, command: string, timeoutMs: number) =>
  peer.command(command, {}, timeoutMs).then(result => ({ result }), error => ({ error: String(error.detail?.message ?? error.message) + (error.detail?.code === undefined ? '' : ' (code ' + error.detail.code + ')') }))
const proposal = (required: { chains: string[]; methods: string[] }, optional?: { chains: string[]; methods: string[] }) => ({
  requiredNamespaces: { tezos: { ...required, events: [] } },
  ...(optional ? { optionalNamespaces: { tezos: { ...optional, events } } } : {})
})
const chainsOf = (session: Session | undefined) => [...new Set((session?.namespaces.tezos?.accounts ?? []).map(account => account.split(':').slice(0, 2).join(':')))].sort()
const storedPermissions = async (wallet: Peer) => (await wallet.call('getPermissions') as { network: { type: string }; scopes: string[] }[]).map(row => row.network.type + ':' + row.scopes.join('+'))
const publishes = (relay: WcRelay, tag: number, from: number) => relay.log.filter(record => record.method === 'irn_publish' && record.tag === tag && record.at >= from).length

const activeAccount = async (dapp: Peer) => (await dapp.call('getActiveAccount') as { address?: string } | null)?.address
/** The dApp's account, waiting up to the limit for it to become the expected one. */
async function accountWithin(dapp: Peer, expected: string, limitMs = 5_000) {
  const deadline = Date.now() + limitMs
  let account = await activeAccount(dapp)
  while (account !== expected && Date.now() < deadline) {
    await sleep(100)
    account = await activeAccount(dapp)
  }
  return account
}

/** A Beacon dApp and a Beacon wallet paired over WalletConnect, and a change to another account on the same network. */
async function accountChangeSession(environment: Environment) {
  const group = await environment.matrix(1)
  const relay = await environment.walletConnect()
  const walletConnect = { projectId: 'beacon-suite', relayUrl: relay.url }
  const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group), walletConnect })
  if (!await hasWalletConnect(wallet)) return noWalletTransport
  const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group), walletConnect })
  const paired = await pairWalletConnect(dapp, wallet)
  if (failed(paired)) return { status: 'fail' as const, detail: 'pairing failed: ' + failed(paired) }
  type Row = { senderId: string; address: string }
  const senderId = ((await wallet.call('getPermissions') as Row[])[0]!).senderId
  return {
    relay, wallet, dapp,
    stored: async () => (await wallet.call('getPermissions') as Row[])[0]?.address,
    change: () => wallet.background('changeAccount', senderId, { ...secondAccount, network: { type: 'mainnet' }, scopes: ['operation_request', 'sign'], walletType: 'implicit' })
  }
}

/** A Beacon dApp paired with a bare sign-client that acts as the wallet and approves what the dApp proposed. */
async function beaconDappWithBareWallet(environment: Environment, accepted: Record<string, string>) {
  const group = await environment.matrix(1)
  const relay = await environment.walletConnect()
  const walletConnect = { projectId: 'beacon-suite', relayUrl: relay.url }
  const wallet = await environment.peer('walletconnect', 'Bare wallet', { walletConnect }, { lane: 'wallet' })
  const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group), walletConnect })
  const since = dapp.mark()
  const permission = await dapp.background('requestPermissions')
  await dapp.waitFor('PAIR_INIT', { since })
  await wallet.command('signClient', { method: 'pair', args: { uri: await walletConnectUri(dapp) } })
  const proposed = await wallet.waitFor('session_proposal')
  const required = proposed.params.requiredNamespaces?.tezos ?? {}
  const optional = proposed.params.optionalNamespaces?.tezos ?? {}
  const namespaces = {
    tezos: {
      accounts: [(required.chains?.[0] ?? chain('mainnet')) + ':' + firstAccount.address],
      methods: [...new Set([...(required.methods ?? []), ...(optional.methods ?? [])])],
      events: [...new Set([...(required.events ?? []), ...(optional.events ?? [])])]
    }
  }
  const approved = await wallet.command('signClient', {
    method: 'approve',
    args: { id: proposed.id, namespaces, sessionProperties: { algo: 'ed25519', address: firstAccount.address, pubkey: firstAccount.publicKey, ...accepted } }
  }) as { topic: string }
  const paired = await settle(permission.done, 25_000, 'permission request')
  return { relay, wallet, dapp, paired, topic: approved.topic, namespaces, proposedProperties: proposed.params.sessionProperties as Record<string, string> | undefined, chainId: required.chains?.[0] ?? chain('mainnet') }
}

export const walletConnectChecks: readonly RelayCheck[] = [
  {
    id: 'wc.consent-network',
    async run(environment) {
      const { wallet, walletConnect } = await walletWithRelay(environment)
      if (!await hasWalletConnect(wallet)) return noWalletTransport
      const both = ['operation_request', 'sign']
      const problems: string[] = []
      // The wallet shows and approves mainnet; the proposal also lists two optional chains.
      const optionalChains = await propose(environment, wallet, walletConnect,
        proposal({ chains: [chain('mainnet')], methods }, { chains: [chain('ghostnet'), chain('shadownet')], methods }), { network: 'mainnet', scopes: both })
      if (!optionalChains.session) problems.push('approving the required network failed: ' + optionalChains.rejection)
      else if (chainsOf(optionalChains.session).join() !== chain('mainnet')) problems.push('approving mainnet put the account on ' + chainsOf(optionalChains.session).join(', '))
      // A proposal that requires two networks cannot be answered by one permission response.
      const twoRequired = await propose(environment, wallet, walletConnect, proposal({ chains: [chain('mainnet'), chain('ghostnet')], methods }), undefined)
      if (twoRequired.walletRequests.length > 0) problems.push('a proposal that requires two networks was shown to the wallet application')
      if (twoRequired.session) problems.push('a proposal that requires two networks was approved')
      // The wallet application answers with a network the dApp did not ask for.
      const before = await storedPermissions(wallet)
      const otherNetwork = await propose(environment, wallet, walletConnect, proposal({ chains: [chain('mainnet')], methods }), { network: 'ghostnet', scopes: both })
      if (otherNetwork.session) problems.push('a response for ghostnet approved a mainnet proposal with accounts on ' + chainsOf(otherNetwork.session).join(', '))
      if (!otherNetwork.respondError) problems.push('the wallet application was not told that its network was not requested')
      const after = await storedPermissions(wallet)
      if (after.length !== before.length) problems.push('a permission was stored for the refused response: ' + after.join(', '))
      return verdict(problems, {
        optionalChains: { accountsOn: chainsOf(optionalChains.session), rejection: optionalChains.rejection },
        twoRequired: { shownToWallet: twoRequired.walletRequests.length, rejection: twoRequired.rejection },
        otherNetwork: { accountsOn: chainsOf(otherNetwork.session), rejection: otherNetwork.rejection, respondError: otherNetwork.respondError, permissions: after }
      }, 'The approved session holds an account on the consented network only; unanswerable proposals and responses for other networks are rejected')
    }
  },
  {
    id: 'wc.granted-methods',
    async run(environment) {
      const { wallet, walletConnect } = await walletWithRelay(environment)
      if (!await hasWalletConnect(wallet)) return noWalletTransport
      const problems: string[] = []
      // The user grants signing only; the dApp also offered tezos_send as optional.
      const signOnly = await propose(environment, wallet, walletConnect,
        proposal({ chains: [chain('mainnet')], methods: ['tezos_getAccounts'] }, { chains: [chain('mainnet')], methods: ['tezos_send', 'tezos_sign'] }), { network: 'mainnet', scopes: ['sign'] })
      const approved = signOnly.session?.namespaces.tezos?.methods ?? []
      if (!signOnly.session) problems.push('the sign-only approval failed: ' + signOnly.rejection)
      if (approved.includes('tezos_send')) problems.push('a sign-only grant approved tezos_send')
      const answers: Record<string, string> = {}
      if (signOnly.session) {
        // A hostile dApp skips its own client's check and sends the request anyway.
        await signOnly.dapp.command('skipValidation', { method: 'isValidRequest' })
        const since = wallet.mark()
        for (const method of ['tezos_send', 'tezos_unknown']) {
          const params = method === 'tezos_send' ? { account: firstAccount.address, operations: operationRequest.operationDetails } : {}
          const answer = await Promise.race([
            signOnly.dapp.command('signClient', { method: 'request', args: { topic: signOnly.session.topic, chainId: chain('mainnet'), request: { method, params } } }, 8_000)
              .then(result => 'result ' + JSON.stringify(result), error => 'error ' + String(error.detail?.code ?? '') + ' ' + String(error.detail?.message ?? error.message)),
            sleep(6_000).then(() => 'no answer')
          ])
          answers[method] = answer
        }
        const reached = wallet.events.slice(since).filter(event => event.name === 'request').map(event => event.data.message.type)
        answers.reachedWalletApplication = reached.join(', ') || 'nothing'
        if (reached.length > 0) problems.push('a request for a method the session did not grant reached the wallet application: ' + reached.join(', '))
        // The wallet's sign-client already refuses a method outside the session, with an error
        // object that arrives empty; Beacon's own 3001 and -32601 answers are a second line.
        if (!/^error /.test(answers.tezos_send!)) problems.push('tezos_send on a sign-only session was answered with: ' + answers.tezos_send)
        if (!/^error /.test(answers.tezos_unknown!)) problems.push('an unknown method was answered with: ' + answers.tezos_unknown)
      }
      // The dApp requires tezos_send; a sign-only grant cannot satisfy it.
      const before = await storedPermissions(wallet)
      const requiredSend = await propose(environment, wallet, walletConnect, proposal({ chains: [chain('mainnet')], methods }), { network: 'mainnet', scopes: ['sign'] })
      if (requiredSend.session) problems.push('a sign-only grant approved a proposal that requires tezos_send, with methods ' + requiredSend.session.namespaces.tezos?.methods.join(', '))
      if (requiredSend.respondError && !/WalletConnectProposalRejectedError/.test(requiredSend.respondError)) problems.push('the wallet application got ' + requiredSend.respondError)
      const after = await storedPermissions(wallet)
      if (after.length !== before.length) problems.push('a permission was stored for the rejected proposal')
      return verdict(problems, {
        signOnly: { approvedMethods: approved, rejection: signOnly.rejection, answers },
        requiredSend: { approvedMethods: requiredSend.session?.namespaces.tezos?.methods, rejection: requiredSend.rejection, respondError: requiredSend.respondError }
      }, 'The session holds only requested methods that the grant covers; requests for ungranted and unknown methods get an error and never reach the wallet application')
    }
  },
  {
    id: 'wc.request-ack.correlation',
    async run(environment) {
      const { wallet, dapp, paired, topic, chainId, proposedProperties } = await beaconDappWithBareWallet(environment, { beacon_request_ack_accepted: '1' })
      if (failed(paired)) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      const problems: string[] = []
      const acknowledged = (since: number) => dapp.count('ACKNOWLEDGE_RECEIVED', undefined, since)
      const emit = async (data: unknown) => {
        await wallet.command('signClient', { method: 'emit', args: { topic, chainId, event: { name: 'requestAcknowledged', data } } })
        await sleep(400)
      }
      const incoming = async (since: number, method: string) => {
        const event = await wallet.waitFor('session_request', { since, where: data => data.params.request.method === method, timeoutMs: 15_000 })
        return { id: event.id as number, reference: event.params.request.params.beaconRequest as { version: number; id: string; token: string } | undefined }
      }
      const respond = (id: number, result: unknown) => wallet.command('signClient', { method: 'respond', args: { topic, response: { id, jsonrpc: '2.0', result } } })
      const steps: Record<string, number> = {}

      let since = dapp.mark()
      let walletSince = wallet.mark()
      const signing = await dapp.background('requestSignPayload', signRequest)
      const first = await incoming(walletSince, 'tezos_sign')
      if (!first.reference) {
        await respond(first.id, { signature: 'edsigtXomBKi5CTRf5cjATJWSyaRvhfYNHqSUGrn4SdbYRcGwQrUGjzEfQDTuqHhuA8b2d8NarZjz8TRf65WkpQmo423BtomS8Q' })
        return { status: 'fail', detail: 'The dApp request carries no beaconRequest reference, so no acknowledgement can be matched to it', observed: { proposedProperties } }
      }
      await emit({ version: 1, id: first.reference.id, token: 'not-the-token' })
      steps.afterWrongToken = acknowledged(since)
      await emit({ version: 1, id: 'not-a-request', token: first.reference.token })
      steps.afterUnknownId = acknowledged(since)
      await emit({ id: first.reference.id })
      steps.afterLegacyShape = acknowledged(since)
      await emit(first.reference)
      steps.afterMatching = acknowledged(since)
      await emit(first.reference)
      steps.afterRepeat = acknowledged(since)
      await respond(first.id, { signature: 'edsigtXomBKi5CTRf5cjATJWSyaRvhfYNHqSUGrn4SdbYRcGwQrUGjzEfQDTuqHhuA8b2d8NarZjz8TRf65WkpQmo423BtomS8Q' })
      const signed = await settle(signing.done, 15_000, 'sign request')
      if (failed(signed)) problems.push('the acknowledged request was not answered: ' + failed(signed))
      if (steps.afterWrongToken !== 0) problems.push('an acknowledgement with the wrong token was accepted')
      if (steps.afterUnknownId !== 0) problems.push('an acknowledgement for an unknown request was accepted')
      if (steps.afterLegacyShape !== 0) problems.push('an acknowledgement without a token was accepted')
      if (steps.afterMatching !== 1) problems.push('the matching acknowledgement was delivered ' + steps.afterMatching + ' times')
      if (steps.afterRepeat !== 1) problems.push('a repeated acknowledgement was delivered again')

      // A second request: the first request's acknowledgement data must not count for it.
      await sleep(6_500)
      since = dapp.mark()
      walletSince = wallet.mark()
      const second = await dapp.background('requestOperation', operationRequest)
      const next = await incoming(walletSince, 'tezos_send')
      if (next.reference) {
        await emit(first.reference)
        await emit({ version: 1, id: next.reference.id, token: first.reference.token })
        await emit({ version: 1, id: first.reference.id, token: next.reference.token })
        steps.afterStaleAndMixed = acknowledged(since)
        if (steps.afterStaleAndMixed !== 0) problems.push('an acknowledgement of the finished request, or one that mixes two requests, was accepted')
        await emit(next.reference)
        steps.afterSecondMatching = acknowledged(since)
        if (steps.afterSecondMatching !== 1) problems.push('the acknowledgement of the second request was delivered ' + steps.afterSecondMatching + ' times')
      } else problems.push('the second request carries no beaconRequest reference')
      await respond(next.id, { operationHash: 'onvsLP3JFZia2mzZKWaFuFkWg2L5p3BDUhzh5Kr6CiDDN3rtQ1D' })
      const sent = await settle(second.done, 15_000, 'operation request')
      if (failed(sent)) problems.push('the second request was not answered: ' + failed(sent))
      return verdict(problems, { steps, proposedProperties }, 'An acknowledgement is delivered once, for the pending request whose ID and token it carries; wrong, stale, mixed, legacy and repeated ones are ignored')
    }
  },
  {
    id: 'wc.request-ack.end-to-end',
    async run(environment) {
      const group = await environment.matrix(1)
      const relay = await environment.walletConnect()
      const walletConnect = { projectId: 'beacon-suite', relayUrl: relay.url }
      const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group), walletConnect })
      if (!await hasWalletConnect(wallet)) return noWalletTransport
      const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group), walletConnect })
      const paired = await pairWalletConnect(dapp, wallet)
      if (failed(paired)) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      // The wallet application answers only after the dApp had time to see the acknowledgement,
      // as a person would. An instant answer can overtake the acknowledgement on the relay.
      await wallet.command('setRespond', { mode: 'manual' })
      await paced(dapp)
      const since = dapp.mark()
      const walletSince = wallet.mark()
      const signing = await dapp.background('requestSignPayload', signRequest)
      const shown = await wallet.waitFor('request', { since: walletSince, timeoutMs: 15_000 })
      const acknowledged = await dapp.waitFor('ACKNOWLEDGE_RECEIVED', { since, timeoutMs: 5_000 }).then(() => true, () => false)
      await wallet.command('approve', { id: shown.message.id })
      const signed = await settle(signing.done, 15_000, 'sign request')
      const names = dapp.events.slice(since).map(event => event.name).filter(name => /SIGN_REQUEST|ACKNOWLEDGE/.test(name))
      const problems: string[] = []
      if (failed(signed)) problems.push('signing failed: ' + failed(signed))
      const acks = names.filter(name => name === 'ACKNOWLEDGE_RECEIVED').length
      if (!acknowledged || acks !== 1) problems.push('the dApp saw ' + acks + ' acknowledgements for one request, ' + (acknowledged ? 'one' : 'none') + ' of them within five seconds and before the wallet answered')
      return verdict(problems, { events: names }, 'A Beacon dApp gets one acknowledgement from a Beacon wallet while the request is still open')
    }
  },
  {
    id: 'wc.account-change',
    async run(environment) {
      const group = await environment.matrix(1)
      const relay = await environment.walletConnect()
      const walletConnect = { projectId: 'beacon-suite', relayUrl: relay.url }
      const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group), walletConnect })
      if (!await hasWalletConnect(wallet)) return noWalletTransport
      const dapp = await environment.peer('dapp', 'dApp', { matrixNodes: nodes(group), walletConnect })
      const paired = await pairWalletConnect(dapp, wallet)
      if (failed(paired)) return { status: 'fail', detail: 'pairing failed: ' + failed(paired) }
      type Row = { senderId: string; address: string; network: { type: string }; scopes: string[] }
      const permission = async () => (await wallet.call('getPermissions') as Row[])[0]
      const active = async () => (await dapp.call('getActiveAccount') as { address?: string } | null)?.address
      const change = (input: Record<string, unknown>) => wallet.call('changeAccount', senderId, input)
        .then(() => 'accepted', error => (error.detail ? String(error.detail.name) + ': ' + String(error.detail.message) : String(error.message)).replace(/\s+/g, ' '))
      const senderId = (await permission())!.senderId
      const both = ['operation_request', 'sign']
      const problems: string[] = []
      const observed: Record<string, unknown> = {}
      const settleAccount = async (expected: string) => {
        for (let attempt = 0; attempt < 20 && await active() !== expected; attempt++) await sleep(250)
        return active()
      }
      // Changes the session cannot take: another network, then fewer methods than the dApp required.
      for (const [label, input] of [
        ['another network', { ...secondAccount, network: { type: 'ghostnet' }, scopes: both, walletType: 'implicit' }],
        ['fewer methods', { ...secondAccount, network: { type: 'mainnet' }, scopes: ['sign'], walletType: 'implicit' }]
      ] as const) {
        const from = Date.now()
        const relayFrom = relay.log.at(-1)?.at ?? 0
        const outcome = await change(input)
        await sleep(1_000)
        const stored = await permission()
        const entry = { outcome, storedAddress: stored?.address, storedNetwork: stored?.network.type, storedScopes: stored?.scopes, dappAccount: await active(), sessionUpdatesSent: publishes(relay, 1104, relayFrom + 1), ms: Date.now() - from }
        observed[label] = entry
        if (outcome === 'accepted') problems.push('a change to ' + label + ' was accepted')
        else if (!/^WalletConnectPairingRequiredError/.test(outcome)) problems.push('a change to ' + label + ' failed with ' + outcome)
        if (stored?.address !== firstAccount.address || stored.network.type !== 'mainnet' || stored.scopes.length !== 2) problems.push('a refused change to ' + label + ' altered the stored permission')
        if (entry.dappAccount !== firstAccount.address) problems.push('a refused change to ' + label + ' altered the dApp account')
        if (entry.sessionUpdatesSent > 0) problems.push('a refused change to ' + label + ' sent a session update')
      }
      // A change the session can take: another account on the same network with the same methods.
      // The dApp's answer to the session update takes 300 ms here. An answer that arrives at once is
      // the subject of wc.account-change.fast-answer.
      relay.delayedTag = { tag: 1105, ms: 300 }
      const relayMark = relay.log.length
      const outcome = await change({ ...secondAccount, network: { type: 'mainnet' }, scopes: both, walletType: 'implicit' })
      const dappAccount = await settleAccount(secondAccount.address)
      const stored = await permission()
      observed['same network'] = { outcome, storedAddress: stored?.address, dappAccount }
      if (outcome !== 'accepted') {
        // Evidence for a change that should have gone through: what crossed the relay and what each side logged.
        observed.relay = relay.log.slice(relayMark).map(record => record.at + ' ' + record.method + (record.tag ? ' ' + record.tag : '') + (record.clients === undefined ? '' : ' to ' + record.clients))
        observed.relayConnections = relay.connections()
        observed.dappLog = (await dapp.command('logMatches', { pattern: 'session_update|session update|relayer|Relayer' }).catch(() => []) as string[]).slice(-8).map(line => line.slice(0, 240))
        observed.walletLog = (await wallet.command('logMatches', { pattern: 'update|relayer|Relayer' }).catch(() => []) as string[]).slice(-8).map(line => line.slice(0, 240))
      }
      if (outcome !== 'accepted') problems.push('a change to another account on the same network failed with ' + outcome)
      if (stored?.address !== secondAccount.address) problems.push('the wallet did not store the new account')
      if (dappAccount !== secondAccount.address) problems.push('the dApp did not switch to the new account')
      const signed = await sign(dapp)
      if (failed(signed)) problems.push('the dApp cannot sign after the account change: ' + failed(signed))
      return verdict(problems, observed, 'Account changes the session cannot take are refused with WalletConnectPairingRequiredError and change nothing; a same-network change reaches the dApp as a session update')
    }
  },
  {
    id: 'wc.account-change.fast-answer',
    async run(environment) {
      const session = await accountChangeSession(environment)
      if ('status' in session) return session
      const { relay, dapp, change, stored } = session
      // The relay confirms the wallet's publish 400 ms after it has passed the update on, so the
      // dApp's answer reaches the wallet before the wallet's own publish call returns.
      relay.publishAckDelayMs = 400
      const mark = relay.log.length
      const started = Date.now()
      const outcome = await settle((await change()).done, 15_000, 'account change')
      relay.publishAckDelayMs = 0
      // The dApp applies the update a moment after the wallet's call returns.
      const dappAccount = await accountWithin(dapp, secondAccount.address)
      const walletStored = await stored()
      const crossed = relay.log.slice(mark).filter(record => record.tag === 1104 || record.tag === 1105).map(record => record.method + ' ' + record.tag)
      const problems: string[] = []
      if (outcome.error?.name === 'Timeout') problems.push('changeAccount() was still pending 15 seconds after the call')
      else if (failed(outcome)) problems.push('changeAccount() failed ' + (Date.now() - started) + ' ms after the call: ' + failed(outcome))
      if (dappAccount !== secondAccount.address) problems.push('the dApp did not switch to the new account')
      if (walletStored !== secondAccount.address) problems.push('the wallet still stores ' + walletStored + (dappAccount === secondAccount.address ? ' while the dApp already uses the new account' : ''))
      return verdict(problems, { outcome: failed(outcome) ?? 'accepted', dappAccount, walletStoredAccount: walletStored, relay: crossed },
        'An account change completes when the dApp answers the session update before the relay has confirmed the wallet\'s publish')
    }
  },
  {
    id: 'wc.account-change.dapp-offline',
    timeoutMs: (absenceSeconds + 150) * 1000,
    async run(environment) {
      const session = await accountChangeSession(environment)
      if ('status' in session) return session
      const { relay, dapp, change, stored } = session
      // The relay takes the update but cannot deliver it, as when the dApp's tab is closed.
      relay.hold()
      const started = Date.now()
      let settledAfterMs: number | undefined
      const done = (await change()).done.then(outcome => { settledAfterMs = Date.now() - started; return outcome })
      await sleep(3_000)
      const afterThreeSeconds = { settled: settledAfterMs !== undefined, walletStored: await stored(), dappAccount: await activeAccount(dapp) }
      await sleep(Math.max(0, absenceSeconds * 1000 - 3_000))
      const beforeReturn = { settledAfterMs, walletStored: await stored(), dappAccount: await activeAccount(dapp), updatesHeld: relay.heldCount() }
      relay.release()
      const outcome = await settle(done, 15_000, 'account change')
      const dappAccount = await accountWithin(dapp, secondAccount.address)
      const walletStored = await stored()
      const signed = await sign(dapp)
      const problems: string[] = []
      if (beforeReturn.updatesHeld === 0) problems.push('the wallet sent no session update for the relay to hold')
      if (beforeReturn.dappAccount !== firstAccount.address) problems.push('the dApp switched while it was offline')
      if (!afterThreeSeconds.settled) problems.push('changeAccount() was still pending three seconds after the relay took the update' + (settledAfterMs === undefined ? '' : ' and ended after ' + settledAfterMs + ' ms'))
      if (failed(outcome)) problems.push('changeAccount() failed: ' + failed(outcome))
      if (walletStored !== secondAccount.address || dappAccount !== secondAccount.address) problems.push('after the dApp returned, the wallet stores ' + walletStored + ' and the dApp uses ' + dappAccount)
      if (failed(signed)) problems.push('the dApp cannot sign after it returned: ' + failed(signed))
      return verdict(problems, { absenceSeconds, afterThreeSeconds, beforeReturn, outcome: failed(outcome) ?? 'accepted', settledAfterMs, walletStored, dappAccount },
        'An account change made while the dApp is offline completes at once on the wallet and reaches the dApp when it returns')
    }
  },
  {
    id: 'wc.account-change.relay-refuses',
    timeoutMs: 480_000,
    async run(environment) {
      const session = await accountChangeSession(environment)
      if ('status' in session) return session
      const { relay, dapp, change, stored } = session
      // The relay neither confirms nor delivers the update.
      relay.hold()
      relay.publishAckDelayMs = 60 * 60_000
      const mark = relay.log.length
      const started = Date.now()
      const outcome = await settle((await change()).done, refusalLimitSeconds * 1000, 'account change')
      const endedAfterMs = Date.now() - started
      const attempts = relay.log.slice(mark).filter(record => record.method === 'irn_publish' && record.tag === 1104).length
      await sleep(1_000)
      const dappAccount = await activeAccount(dapp)
      const walletStored = await stored()
      const problems: string[] = []
      if (attempts === 0) problems.push('the wallet sent no session update for the relay to ignore')
      if (outcome.error?.name === 'Timeout') problems.push('changeAccount() was still pending ' + refusalLimitSeconds + ' seconds after the relay ignored the update')
      else if (!failed(outcome)) problems.push('changeAccount() reported success although the relay never took the update')
      if (walletStored !== firstAccount.address) problems.push('the wallet stores ' + walletStored)
      if (dappAccount !== firstAccount.address) problems.push('the dApp uses ' + dappAccount)
      return verdict(problems, { outcome: failed(outcome) ?? 'accepted', endedAfterMs, publishAttempts: attempts, walletStored, dappAccount },
        'When the relay never takes the session update, changeAccount() fails and both sides keep the old account')
    }
  }
]
