// The Beacon regression checks: which commits each one covers, what the patched SDK must do,
// and the outcome recorded for each lane with its reason. `remote` is the pinned commit of
// taquito-patches. The released lanes are 4.8.4-ecad (historical), 4.8.5-ecad (stable) and
// 4.9.0-ecad (candidate). Commit IDs are the short IDs in docs/beacon-patches.md.
//
// A recorded failure lists the problems the check reports on that lane, in order. A string is
// the exact text; a pattern stands only where a duration or a count of timed retries varies
// from run to run. Every list was taken from real runs. A run that fails for another reason
// does not match, and the verdict says so.
import type { BeaconCheckSpec, BeaconOutcome, BeaconProblem } from '../../scripts/beacon-verdict.ts'

export type CheckKind = 'security' | 'robustness' | 'behaviour' | 'performance' | 'compatibility'
export type CatalogueEntry = BeaconCheckSpec & {
  patches: readonly string[]
  kind: CheckKind
  claim: string
  /** Why the check is kept when a released lane does not fail it, or cannot run it. */
  note?: string
}

const pass: BeaconOutcome = { status: 'pass' }
/** The check passes, but a peer is left with these uncaught errors. On remote this needs a known failure record. */
const passWithUncaught = (...uncaught: BeaconProblem[]): BeaconOutcome => ({ status: 'pass', uncaught })
const fail = (...problems: BeaconProblem[]): BeaconOutcome => ({ status: 'fail', problems })
const notApplicable = (detail: string): BeaconOutcome => ({ status: 'not-applicable', detail })
const timeout = (reason: string): BeaconOutcome => ({ status: 'timeout', reason })
/**
 * The outcome per lane. `released` stands for all three released lanes and `older` for the two
 * 4.8.x lanes; a lane that is not named passes.
 */
const on = (lanes: { released?: BeaconOutcome; older?: BeaconOutcome; historical?: BeaconOutcome; stable?: BeaconOutcome; candidate?: BeaconOutcome; remote?: BeaconOutcome }) => ({
  historical: lanes.historical ?? lanes.older ?? lanes.released ?? pass,
  stable: lanes.stable ?? lanes.older ?? lanes.released ?? pass,
  candidate: lanes.candidate ?? lanes.released ?? pass,
  remote: lanes.remote ?? pass
})
const accountChangeFix = 'https://github.com/ecadlabs/beacon-sdk-taquito-patches/pull/318'
const noWalletTransport = 'beacon-wallet has a WalletConnect transport from 4.9.0 on, so 4.8.x cannot run this check.'
const shortBox = (label: string) => label + ' fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error'

export const catalogue: readonly CatalogueEntry[] = [
  {
    id: 'serializer.wire-format', patches: ['6e9fb4b9', '26a83046'], kind: 'compatibility',
    claim: 'Serialized messages keep the released Base58Check encoding and round-trip.',
    note: 'Passes everywhere by design: it guards the wire format that deployed peers already speak. The index-read and checksum changes touch this code.',
    outcomes: on({})
  },
  {
    id: 'serializer.decode-bound', patches: ['26a83046'], kind: 'security',
    claim: 'A peer-supplied string above 1,048,576 characters is rejected at once with SerializerSizeLimitError; a string of exactly that length is not refused for its size.',
    note: '4.8.x decodes large payloads in quadratic time and does not finish one megabyte within four minutes. That unbounded work is the failure the limit removes.',
    outcomes: on({ older: timeout('4.8.x decodes large payloads in quadratic time and does not finish one megabyte within four minutes.'),
      candidate: fail(/1048577 characters were decoded before being rejected \(Error: Invalid checksum, \d+ ms\)/, /4194304 characters were decoded before being rejected \(Error: Invalid checksum, \d+ ms\)/) })
  },
  {
    id: 'serializer.encode-bound', patches: ['26a83046'], kind: 'security',
    claim: 'Messages up to 767,813 bytes serialize to at most 1,048,576 characters and round-trip; one byte more is refused.',
    note: '4.8.x encodes large payloads in quadratic time and does not finish within four minutes, so its lack of a limit shows as a timeout.',
    outcomes: on({ older: timeout('4.8.x encodes large payloads in quadratic time and does not finish within four minutes, so its lack of a limit shows as a timeout.'),
      candidate: fail('a 767814 byte message was serialized (1048577 characters)') })
  },
  {
    id: 'cryptobox.malformed-input', patches: ['26a83046'], kind: 'security',
    claim: 'Malformed, truncated and non-hex sealed boxes all fail with the same "Decryption failed" error; valid boxes open from bytes and from hex.',
    outcomes: on({ released: fail(shortBox('empty string'), shortBox('zero bytes x0'), shortBox('zero bytes x1'), shortBox('zero bytes x31'), shortBox('zero bytes x32'), shortBox('zero bytes x40'), shortBox('zero bytes x47'), shortBox('valid box cut to 47 bytes'), 'valid hex does not open: Decryption failed', 'valid upper-case hex does not open: Decryption failed', 'empty plaintext does not open: Decryption failed') })
  },
  {
    id: 'session-keys.per-peer', patches: ['29884de1'], kind: 'performance',
    claim: 'Session keys equal an independent derivation for every peer, role and own key pair, also beyond the 64-entry cache.',
    note: 'A performance patch: released versions derive keys on every call and pass. The check guards the new cache against handing one peer\'s keys to another; the mutation control proves it can fail.',
    outcomes: on({})
  },
  {
    id: 'logger.shared-state', patches: ['c4bb7483'], kind: 'behaviour',
    claim: 'Two copies of beacon-core on one page share one logger and one debug flag.',
    outcomes: on({ released: fail('a second copy of beacon-core does not log through the logger set on the first', 'a second copy of beacon-core does not see the debug flag set on the first', 'the first copy does not see the debug flag cleared on the second') })
  },
  {
    id: 'ui.external-packages', patches: ['c4bb7483'], kind: 'behaviour',
    claim: 'beacon-ui ships no bundle.js and loads react, react-dom, beacon-core and beacon-types from the installation instead of carrying copies.',
    outcomes: on({ released: fail('dist/bundle.js is shipped', 'the cjs build contains React', 'the cjs build contains beacon-core', 'the esm build contains React', 'the esm build contains beacon-core', 'loading beacon-ui does not load the installed react package', 'loading beacon-ui does not load the installed beacon-core package') })
  },
  {
    id: 'postmessage.pong-origin', patches: ['26a83046'], kind: 'security',
    claim: 'PostMessageTransport.isAvailable() accepts a pong only from the page\'s own window and origin.',
    outcomes: on({ older: fail('a pong from another window and origin makes the extension look available', 'a pong from another window, same origin makes the extension look available', 'a pong from this window, another origin makes the extension look available', 'a pong without origin makes the extension look available', 'with no pong the probe never settles'),
      candidate: fail('a pong from another window and origin makes the extension look available', 'a pong from another window, same origin makes the extension look available', 'a pong from this window, another origin makes the extension look available', 'a pong without origin makes the extension look available') })
  },
  {
    id: 'matrix.api-prefix', patches: ['7c9e27cc'], kind: 'compatibility',
    claim: 'Every Matrix client request uses /_matrix/client/v3.',
    note: 'Released versions use the legacy r0 prefix, which the Octez relays still serve. The local relay serves both, so mixed-version pairs keep working.',
    outcomes: on({ released: fail('client requests use r0') })
  },
  {
    id: 'matrix.relay-probe.two-first', patches: ['4bb1cc20'], kind: 'performance',
    claim: 'With several healthy relays in one region, discovery asks two before login instead of all of them.',
    outcomes: on({ released: fail('6 of 6 healthy relays were probed before login') })
  },
  {
    id: 'matrix.relay-probe.dead-first', patches: ['4bb1cc20'], kind: 'robustness',
    claim: 'When the first relays asked drop the connection, the client logs in to another relay within three seconds of its first probe.',
    note: 'Released versions ask every relay at once and pass. The check guards the new two-step probe; the mutation control removes the second step.',
    outcomes: on({})
  },
  {
    id: 'matrix.relay-probe.slow-first', patches: ['4bb1cc20'], kind: 'robustness',
    claim: 'When the first relays asked stay silent, the client widens the probe after one second and logs in to another relay within four seconds of its first probe.',
    note: '4.9.0 asks every relay at once and uses the first answer, so it passes. 4.8.x waits for the silent relays and fails. The mutation controls delay or remove the widening.',
    outcomes: on({ older: fail(/login came \d+ ms after the first probe/) })
  },
  {
    id: 'matrix.relay-probe.lying-first', patches: ['4bb1cc20'], kind: 'robustness',
    claim: 'When the first relays asked answer 200 with a body that is not relay information, the client logs in to another relay within three seconds of its first probe.',
    note: 'Released versions ask every relay at once and pass. The mutation control removes the second probe step.',
    outcomes: on({})
  },
  {
    id: 'matrix.renewal.backoff', patches: ['88fd9064'], kind: 'robustness',
    claim: 'Failed token renewals wait about 5, then about 10 seconds, and the session recovers when login works again.',
    outcomes: on({ older: fail('the dApp never tried to renew its token', 'the session did not recover once login worked again: Error: no successful login within 40 seconds'),
      candidate: fail(/\d+ login attempts in 28 seconds/, /login retried after \d+ ms/, /the wait did not grow: \d+(?:, \d+)* ms/) })
  },
  {
    id: 'matrix.renewal.retry-after', patches: ['88fd9064'], kind: 'robustness',
    claim: 'After a 429 with retry_after_ms the client logs in again only after that wait; focus, online and visibility events do not shorten it.',
    outcomes: on({ older: fail('the dApp never tried to renew its token', 'the session did not recover after the wait: Error: no successful login within 30 seconds'),
      candidate: fail(/\d+ logins within 11 seconds although the relay asked for a 14 second wait: at \d+(?:, \d+)* ms/, /the next login came \d+ ms after the 429/) })
  },
  {
    id: 'matrix.deactivation.stop', patches: ['88fd9064'], kind: 'robustness',
    claim: 'After M_USER_DEACTIVATED during a session the client stops logging in, stores a new seed for the next page load and reports NOT_CONNECTED.',
    outcomes: on({ older: fail('the dApp never tried to renew its token', 'no new SDK seed was stored for the next page load', 'the transport did not report NOT_CONNECTED'),
      candidate: fail(/\d+ login attempts after the account was deactivated/, 'no new SDK seed was stored for the next page load', 'the transport did not report NOT_CONNECTED') })
  },
  {
    id: 'matrix.sync-filter.upload', patches: ['5b7f760d'], kind: 'performance',
    claim: 'Each peer uploads a sync filter after login, later /sync requests name it, and it keeps create, member and message events.',
    outcomes: on({ released: fail('the wallet uploaded no sync filter', 'no /sync request of the wallet named its filter', 'the dApp uploaded no sync filter', 'no /sync request of the dApp named its filter') })
  },
  {
    id: 'matrix.sync-filter.events-kept', patches: ['5b7f760d', '4bcf506b', 'f8604ff6'], kind: 'compatibility',
    claim: 'Pairing, permission, sign and operation requests work with the relay applying the filter, after a token renewal, after the relay forgets the filter and after a reload.',
    note: '4.9.0 syncs without a filter and passes. 4.8.x never renews an expired access token, so its steps after the token expiry fail. The check guards the filter against dropping an event Beacon needs; the mutation control drops message events.',
    outcomes: on({ older: fail('invite-with-room-state: sign after token renewal failed: Error: {"errcode":"M_UNKNOWN_TOKEN","error":"Invalid access token passed.","soft_logout":false}', 'invite-with-room-state: sign after the relay forgot the filters failed: Error: {"errcode":"M_UNKNOWN_TOKEN","error":"Invalid access token passed.","soft_logout":false}', 'invite-with-room-state: sign after a reload of the dApp failed: Timeout: No answer to the requestSignPayload within 30000 ms', 'invite-alone: sign after token renewal failed: Error: {"errcode":"M_UNKNOWN_TOKEN","error":"Invalid access token passed.","soft_logout":false}', 'invite-alone: sign after the relay forgot the filters failed: Error: {"errcode":"M_UNKNOWN_TOKEN","error":"Invalid access token passed.","soft_logout":false}', 'invite-alone: sign after a reload of the dApp failed: Timeout: No answer to the requestSignPayload within 30000 ms') })
  },
  {
    id: 'wallet.permissions.remove-peer', patches: ['65f8e861'], kind: 'security',
    claim: 'Removing one dApp keeps another dApp\'s permission for the same account.',
    outcomes: on({ released: fail('removing dApp A also removed the permission of dApp B') })
  },
  {
    id: 'wallet.permissions.change-account', patches: ['65f8e861'], kind: 'security',
    claim: 'Changing the account for one dApp keeps another dApp\'s permission for the old account.',
    note: 'WalletClient.changeAccount exists from 4.9.0 on.',
    outcomes: on({ older: notApplicable('This version has no WalletClient.changeAccount'),
      candidate: fail('changing the account of dApp A removed or changed the permission of dApp B') })
  },
  {
    id: 'wallet.permissions.both-sender-ids', patches: ['bb484c6e'], kind: 'robustness',
    claim: 'Removing a dApp removes the permission rows that name it in senderId or in appMetadata.senderId, and no others.',
    outcomes: on({ released: fail('a permission whose senderId names the removed dApp stayed in storage', 'the permission of dApp B was removed') })
  },
  {
    id: 'wc.consent-network', patches: ['3af796c0'], kind: 'security',
    claim: 'An approved WalletConnect session holds an account on the consented network only; proposals that require several networks and responses for an unrequested network are rejected.',
    note: noWalletTransport,
    outcomes: on({ older: notApplicable('This version has no WalletConnect transport in beacon-wallet'),
      candidate: fail('approving mainnet put the account on tezos:ghostnet, tezos:mainnet, tezos:shadownet', 'a proposal that requires two networks was shown to the wallet application', 'a response for ghostnet approved a mainnet proposal with accounts on tezos:ghostnet, tezos:mainnet', 'the wallet application was not told that its network was not requested', 'a permission was stored for the refused response: mainnet:operation_request+sign, ghostnet:operation_request+sign') })
  },
  {
    id: 'wc.granted-methods', patches: ['9c1a2604'], kind: 'security',
    claim: 'A session holds only requested methods that the grant covers; requests for other methods never reach the wallet application; a grant that misses a required method rejects the proposal.',
    note: noWalletTransport,
    outcomes: on({ older: notApplicable('This version has no WalletConnect transport in beacon-wallet'),
      candidate: fail('a sign-only grant approved tezos_send', 'a request for a method the session did not grant reached the wallet application: operation_request', 'tezos_send on a sign-only session was answered with: no answer', 'a sign-only grant approved a proposal that requires tezos_send, with methods tezos_getAccounts, tezos_send, tezos_sign', 'a permission was stored for the rejected proposal') })
  },
  {
    id: 'wc.request-ack.correlation', patches: ['e1f0cf89'], kind: 'security',
    claim: 'The dApp delivers a WalletConnect acknowledgement once, for the pending request whose ID and token it carries, and ignores wrong, stale, mixed, legacy and repeated ones.',
    note: 'Released dApps never accept a WalletConnect acknowledgement, so they fail the first step: their requests carry no reference to match.',
    outcomes: on({ released: fail('The dApp request carries no beaconRequest reference, so no acknowledgement can be matched to it') })
  },
  {
    id: 'wc.request-ack.end-to-end', patches: ['e1f0cf89'], kind: 'behaviour',
    claim: 'A Beacon dApp gets exactly one acknowledgement from a Beacon wallet while the request is still open.',
    note: noWalletTransport,
    outcomes: on({ older: notApplicable('This version has no WalletConnect transport in beacon-wallet'),
      candidate: fail('the dApp saw 0 acknowledgements for one request, none of them within five seconds and before the wallet answered') })
  },
  {
    id: 'wc.account-change', patches: ['9c1a2604', 'ffe3153e'], kind: 'security',
    claim: 'Account changes the session cannot take are refused with WalletConnectPairingRequiredError and change nothing; a same-network change reaches the dApp as a session update.',
    note: noWalletTransport,
    outcomes: on({ older: notApplicable('This version has no WalletConnect transport in beacon-wallet'),
      candidate: fail('a change to another network was accepted', 'a refused change to another network altered the stored permission', 'a change to fewer methods was accepted', 'a refused change to fewer methods altered the stored permission', 'the dApp did not switch to the new account') })
  },
  {
    id: 'wc.account-change.fast-answer', patches: ['9c1a2604'], kind: 'robustness',
    claim: 'changeAccount() completes, and both sides end on the new account, when the dApp answers the session update before the relay has confirmed the wallet\'s publish.',
    note: noWalletTransport + ' 4.9.0 does not send a session update for an account change at all.',
    knownFailure: { pull: accountChangeFix, note: 'changeAccount() waits for the dApp\'s answer, and sign-client 2.18.0 drops an answer that arrives before the caller asks for it. The call stays pending and the wallet keeps the old account while the dApp uses the new one.' },
    outcomes: on({ older: notApplicable('This version has no WalletConnect transport in beacon-wallet'),
      candidate: fail('the dApp did not switch to the new account'),
      remote: fail('changeAccount() was still pending 15 seconds after the call', 'the wallet still stores tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw while the dApp already uses the new account') })
  },
  {
    id: 'wc.account-change.dapp-offline', patches: ['9c1a2604'], kind: 'robustness',
    claim: 'An account change made while the dApp is offline completes at once on the wallet and reaches the dApp when it returns.',
    note: noWalletTransport + ' 4.9.0 does not send a session update for an account change at all.',
    knownFailure: { pull: accountChangeFix, note: 'changeAccount() waits for the dApp. After five minutes it gives up and the wallet keeps the old account, but the relay still delivers the update, so a dApp that returns later switches alone. The default run keeps the dApp away for 8 seconds and fails because the call is still pending; BEACON_DAPP_ABSENCE_SECONDS=320 shows the two accounts diverge.' },
    outcomes: on({ older: notApplicable('This version has no WalletConnect transport in beacon-wallet'),
      candidate: fail('the wallet sent no session update for the relay to hold', 'after the dApp returned, the wallet stores tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb and the dApp uses tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw'),
      remote: fail(/changeAccount\(\) was still pending three seconds after the relay took the update and ended after \d+ ms/) })
  },
  {
    id: 'wc.account-change.relay-refuses', patches: ['9c1a2604'], kind: 'robustness',
    claim: 'When the relay never takes the session update, changeAccount() fails and both sides keep the old account.',
    note: noWalletTransport + ' 4.9.0 does not send a session update for an account change at all, so its call succeeds without one. The pinned build passes after six minutes: sign-client gives up the publish after one, and the wallet then waits five more for the dApp.',
    knownFailure: { pull: accountChangeFix, note: 'The check passes, but the wallet is left with an unhandled rejection. changeAccount() waits five minutes for the dApp; when that wait ends, @walletconnect/utils 2.18.0 keeps a rejected promise that nothing handles. With the fix the wallet does not wait, the call fails after one minute and no error goes uncaught.' },
    outcomes: on({ older: notApplicable('This version has no WalletConnect transport in beacon-wallet'),
      candidate: fail('the wallet sent no session update for the relay to ignore', 'changeAccount() reported success although the relay never took the update', 'the wallet stores tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb'),
      remote: passWithUncaught('Wallet: unhandled rejection: Error: (from @walletconnect/utils/dist/index.cjs.js:1:4832)') })
  }
]
