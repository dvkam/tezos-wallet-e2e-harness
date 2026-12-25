// The Beacon regression checks: which commits each one covers, what the patched SDK must do,
// and the outcome recorded for each lane. `remote` is the pinned commit of taquito-patches and
// must pass everything. The released lanes are 4.8.4-ecad (historical), 4.8.5-ecad (stable)
// and 4.9.0-ecad (candidate). Commit IDs are the short IDs in docs/beacon-patches.md.
import type { BeaconCheckSpec, BeaconCheckStatus } from '../../scripts/beacon-verdict.ts'

export type CheckKind = 'security' | 'robustness' | 'behaviour' | 'performance' | 'compatibility'
export type CatalogueEntry = BeaconCheckSpec & {
  patches: readonly string[]
  kind: CheckKind
  claim: string
  /** Why the check is kept when a released lane does not fail it, or cannot run it. */
  note?: string
}

const lanes = (historical: BeaconCheckStatus, stable: BeaconCheckStatus, candidate: BeaconCheckStatus) =>
  ({ expected: { historical, stable, candidate, remote: 'pass' as const } })
/** As `lanes`, for a check that the pinned remote build is known to fail. */
const knownOnRemote = (historical: BeaconCheckStatus, stable: BeaconCheckStatus, candidate: BeaconCheckStatus) =>
  ({ expected: { historical, stable, candidate, remote: 'fail' as const } })
const accountChangeFix = 'https://github.com/ecadlabs/beacon-sdk-taquito-patches/pull/318'
const noWalletTransport = 'beacon-wallet has a WalletConnect transport from 4.9.0 on, so 4.8.x cannot run this check.'

export const catalogue: readonly CatalogueEntry[] = [
  {
    id: 'serializer.wire-format', patches: ['6e9fb4b9', '26a83046'], kind: 'compatibility', ...lanes('pass', 'pass', 'pass'),
    claim: 'Serialized messages keep the released Base58Check encoding and round-trip.',
    note: 'Passes everywhere by design: it guards the wire format that deployed peers already speak. The index-read and checksum changes touch this code.'
  },
  {
    id: 'serializer.decode-bound', patches: ['26a83046'], kind: 'security', ...lanes('timeout', 'timeout', 'fail'),
    claim: 'A peer-supplied string above 1,048,576 characters is rejected at once with SerializerSizeLimitError; a string of exactly that length is decoded.',
    note: '4.8.x decodes large payloads in quadratic time and does not finish one megabyte within four minutes. That unbounded work is the failure the limit removes.'
  },
  {
    id: 'serializer.encode-bound', patches: ['26a83046'], kind: 'security', ...lanes('timeout', 'timeout', 'fail'),
    claim: 'Messages up to 767,813 bytes serialize to at most 1,048,576 characters and round-trip; one byte more is refused.',
    note: '4.8.x encodes large payloads in quadratic time and does not finish within four minutes, so its lack of a limit shows as a timeout.'
  },
  {
    id: 'cryptobox.malformed-input', patches: ['26a83046'], kind: 'security', ...lanes('fail', 'fail', 'fail'),
    claim: 'Malformed, truncated and non-hex sealed boxes all fail with the same "Decryption failed" error; valid boxes open from bytes and from hex.'
  },
  {
    id: 'session-keys.per-peer', patches: ['29884de1'], kind: 'performance', ...lanes('pass', 'pass', 'pass'),
    claim: 'Session keys equal an independent derivation for every peer, role and own key pair, also beyond the 64-entry cache.',
    note: 'A performance patch: released versions derive keys on every call and pass. The check guards the new cache against handing one peer\'s keys to another; the mutation control proves it can fail.'
  },
  {
    id: 'logger.shared-state', patches: ['c4bb7483'], kind: 'behaviour', ...lanes('fail', 'fail', 'fail'),
    claim: 'Two copies of beacon-core on one page share one logger and one debug flag.'
  },
  {
    id: 'ui.external-packages', patches: ['c4bb7483'], kind: 'behaviour', ...lanes('fail', 'fail', 'fail'),
    claim: 'beacon-ui ships no bundle.js and loads react, react-dom, beacon-core and beacon-types from the installation instead of carrying copies.'
  },
  {
    id: 'postmessage.pong-origin', patches: ['26a83046'], kind: 'security', ...lanes('fail', 'fail', 'fail'),
    claim: 'PostMessageTransport.isAvailable() accepts a pong only from the page\'s own window and origin.'
  },
  {
    id: 'matrix.api-prefix', patches: ['7c9e27cc'], kind: 'compatibility', ...lanes('fail', 'fail', 'fail'),
    claim: 'Every Matrix client request uses /_matrix/client/v3.',
    note: 'Released versions use the legacy r0 prefix, which the Octez relays still serve. The local relay serves both, so mixed-version pairs keep working.'
  },
  {
    id: 'matrix.relay-probe.two-first', patches: ['4bb1cc20'], kind: 'performance', ...lanes('fail', 'fail', 'fail'),
    claim: 'With several healthy relays in one region, discovery asks two before login instead of all of them.'
  },
  {
    id: 'matrix.relay-probe.dead-first', patches: ['4bb1cc20'], kind: 'robustness', ...lanes('pass', 'pass', 'pass'),
    claim: 'When the first relays asked drop the connection, the client logs in to another relay within three seconds of its first probe.',
    note: 'Released versions ask every relay at once and pass. The check guards the new two-step probe; the mutation control removes the second step.'
  },
  {
    id: 'matrix.relay-probe.slow-first', patches: ['4bb1cc20'], kind: 'robustness', ...lanes('fail', 'fail', 'pass'),
    claim: 'When the first relays asked stay silent, the client widens the probe after one second and logs in to another relay within four seconds of its first probe.',
    note: '4.9.0 asks every relay at once and uses the first answer, so it passes. 4.8.x waits for the silent relays and fails. The mutation controls delay or remove the widening.'
  },
  {
    id: 'matrix.relay-probe.lying-first', patches: ['4bb1cc20'], kind: 'robustness', ...lanes('pass', 'pass', 'pass'),
    claim: 'When the first relays asked answer 200 with a body that is not relay information, the client logs in to another relay within three seconds of its first probe.',
    note: 'Released versions ask every relay at once and pass. The mutation control removes the second probe step.'
  },
  {
    id: 'matrix.renewal.backoff', patches: ['88fd9064'], kind: 'robustness', ...lanes('fail', 'fail', 'fail'),
    claim: 'Failed token renewals wait about 5, 10, then 20 seconds, and the session recovers when login works again.'
  },
  {
    id: 'matrix.renewal.retry-after', patches: ['88fd9064'], kind: 'robustness', ...lanes('fail', 'fail', 'fail'),
    claim: 'After a 429 with retry_after_ms the client logs in again only after that wait; focus, online and visibility events do not shorten it.'
  },
  {
    id: 'matrix.deactivation.stop', patches: ['88fd9064'], kind: 'robustness', ...lanes('fail', 'fail', 'fail'),
    claim: 'After M_USER_DEACTIVATED during a session the client stops logging in, stores a new seed for the next page load and reports NOT_CONNECTED.'
  },
  {
    id: 'matrix.sync-filter.upload', patches: ['5b7f760d'], kind: 'performance', ...lanes('fail', 'fail', 'fail'),
    claim: 'Each peer uploads a sync filter after login, later /sync requests name it, and it keeps create, member and message events.'
  },
  {
    id: 'matrix.sync-filter.events-kept', patches: ['5b7f760d', '4bcf506b', 'f8604ff6'], kind: 'compatibility', ...lanes('fail', 'fail', 'pass'),
    claim: 'Pairing, permission, sign and operation requests work with the relay applying the filter, after a token renewal, after the relay forgets the filter and after a reload.',
    note: '4.9.0 syncs without a filter and passes. 4.8.x never renews an expired access token, so its steps after the token expiry fail. The check guards the filter against dropping an event Beacon needs; the mutation control drops message events.'
  },
  {
    id: 'wallet.permissions.remove-peer', patches: ['65f8e861'], kind: 'security', ...lanes('fail', 'fail', 'fail'),
    claim: 'Removing one dApp keeps another dApp\'s permission for the same account.'
  },
  {
    id: 'wallet.permissions.change-account', patches: ['65f8e861'], kind: 'security', ...lanes('not-applicable', 'not-applicable', 'fail'),
    claim: 'Changing the account for one dApp keeps another dApp\'s permission for the old account.',
    note: 'WalletClient.changeAccount exists from 4.9.0 on.'
  },
  {
    id: 'wallet.permissions.both-sender-ids', patches: ['bb484c6e'], kind: 'robustness', ...lanes('fail', 'fail', 'fail'),
    claim: 'Removing a dApp removes the permission rows that name it in senderId or in appMetadata.senderId, and no others.'
  },
  {
    id: 'wc.consent-network', patches: ['3af796c0'], kind: 'security', ...lanes('not-applicable', 'not-applicable', 'fail'),
    claim: 'An approved WalletConnect session holds an account on the consented network only; proposals that require several networks and responses for an unrequested network are rejected.',
    note: noWalletTransport
  },
  {
    id: 'wc.granted-methods', patches: ['9c1a2604'], kind: 'security', ...lanes('not-applicable', 'not-applicable', 'fail'),
    claim: 'A session holds only requested methods that the grant covers; requests for other methods never reach the wallet application; a grant that misses a required method rejects the proposal.',
    note: noWalletTransport
  },
  {
    id: 'wc.request-ack.correlation', patches: ['e1f0cf89'], kind: 'security', ...lanes('fail', 'fail', 'fail'),
    claim: 'The dApp delivers a WalletConnect acknowledgement once, for the pending request whose ID and token it carries, and ignores wrong, stale, mixed, legacy and repeated ones.',
    note: 'Released dApps never accept a WalletConnect acknowledgement, so they fail the first step: their requests carry no reference to match.'
  },
  {
    id: 'wc.request-ack.end-to-end', patches: ['e1f0cf89'], kind: 'behaviour', ...lanes('not-applicable', 'not-applicable', 'fail'),
    claim: 'A Beacon dApp gets exactly one acknowledgement from a Beacon wallet while the request is still open.',
    note: noWalletTransport
  },
  {
    id: 'wc.account-change', patches: ['9c1a2604', 'ffe3153e'], kind: 'security', ...lanes('not-applicable', 'not-applicable', 'fail'),
    claim: 'Account changes the session cannot take are refused with WalletConnectPairingRequiredError and change nothing; a same-network change reaches the dApp as a session update.',
    note: noWalletTransport
  },
  {
    id: 'wc.account-change.fast-answer', patches: ['9c1a2604'], kind: 'robustness', ...knownOnRemote('not-applicable', 'not-applicable', 'fail'),
    claim: 'changeAccount() completes, and both sides end on the new account, when the dApp answers the session update before the relay has confirmed the wallet\'s publish.',
    note: noWalletTransport + ' 4.9.0 does not send a session update for an account change at all.',
    knownFailure: { pull: accountChangeFix, note: 'changeAccount() waits for the dApp\'s answer, and sign-client 2.18.0 drops an answer that arrives before the caller asks for it. The call stays pending and the wallet keeps the old account while the dApp uses the new one.' }
  },
  {
    id: 'wc.account-change.dapp-offline', patches: ['9c1a2604'], kind: 'robustness', ...knownOnRemote('not-applicable', 'not-applicable', 'fail'),
    claim: 'An account change made while the dApp is offline completes at once on the wallet and reaches the dApp when it returns.',
    note: noWalletTransport + ' 4.9.0 does not send a session update for an account change at all.',
    knownFailure: { pull: accountChangeFix, note: 'changeAccount() waits for the dApp. After five minutes it gives up and the wallet keeps the old account, but the relay still delivers the update, so a dApp that returns later switches alone. The default run keeps the dApp away for 8 seconds and fails because the call is still pending; BEACON_DAPP_ABSENCE_SECONDS=320 shows the two accounts diverge.' }
  },
  {
    id: 'wc.account-change.relay-refuses', patches: ['9c1a2604'], kind: 'robustness', ...lanes('not-applicable', 'not-applicable', 'fail'),
    claim: 'When the relay never takes the session update, changeAccount() fails and both sides keep the old account.',
    note: noWalletTransport + ' 4.9.0 does not send a session update for an account change at all, so its call succeeds without one. The pinned build passes after six minutes: sign-client gives up the publish after one, and the wallet then waits five more for the dApp.'
  }
]
