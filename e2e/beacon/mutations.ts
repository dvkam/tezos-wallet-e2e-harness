// Mutation controls: each entry undoes one patched behaviour in a copy of the installed remote
// packages. Each check named in `kills` must then fail with exactly the problems listed for it,
// in that order: a check that fails for another reason has not shown that it notices the edit.
// A string is the exact text of a problem; a pattern stands only where a duration or a count of
// timed retries varies. `find` must match the compiled CommonJS file exactly `count` times; when
// the SDK changes that text, the control is reported as stale.
import type { BeaconMutationSpec } from '../../scripts/beacon-verdict.ts'

export type Mutation = BeaconMutationSpec & {
  package: string
  file: string
  find: string
  replace: string
  count?: number
}

const core = '@ecadlabs/beacon-core'
const matrix = '@ecadlabs/beacon-transport-matrix'
const wallet = '@ecadlabs/beacon-wallet'
const matrixClient = 'dist/cjs/matrix-client/MatrixClient.js'
const p2pClient = 'dist/cjs/communication-client/P2PCommunicationClient.js'
const walletTransport = 'dist/cjs/transports/WalletWalletConnectTransport.js'

export const mutations: readonly Mutation[] = [
  { id: 'serializer-changes-wire-format', package: core, file: 'dist/cjs/Serializer.js',
    find: 'const str = JSON.stringify(message);', replace: "const str = JSON.stringify(message) + ' ';", kills: [
      { id: 'serializer.wire-format', problems: ['{"a":1} encodes to 3Kmm359CRHAybaddj', '1023 byte message encodes differently', '1024 byte message encodes differently', '5000 byte message encodes differently'] }
    ] },
  { id: 'serializer-decodes-any-length', package: core, file: 'dist/cjs/Serializer.js',
    find: 'if (encoded.length > maxEncodedLength) {', replace: 'if (false) {', kills: [
      { id: 'serializer.decode-bound', problems: [/1048577 characters were decoded before being rejected \(Error: Invalid checksum, \d+ ms\)/, /4194304 characters were decoded before being rejected \(Error: Invalid checksum, \d+ ms\)/] }
    ] },
  { id: 'serializer-encodes-any-size', package: core, file: 'dist/cjs/Serializer.js',
    find: 'if (bytes.length > maxSerializedBytes) {', replace: 'if (false) {', kills: [
      { id: 'serializer.encode-bound', problems: ['a 767814 byte message was serialized (1048577 characters)'] }
    ] },
  { id: 'cryptobox-skips-length-check', package: '@ecadlabs/beacon-utils', file: 'dist/cjs/utils/crypto.js',
    find: 'if (bytesPayload.length < 32 + exports.secretbox_MACBYTES) {', replace: 'if (false) {', kills: [
      { id: 'cryptobox.malformed-input', problems: ['zero bytes x0 fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error', 'zero bytes x1 fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error', 'zero bytes x31 fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error', 'zero bytes x32 fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error', 'zero bytes x40 fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error', 'zero bytes x47 fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error', 'valid box cut to 47 bytes fails with "secretBox data must be at least 16 bytes" instead of the uniform decryption error'] }
    ] },
  { id: 'session-keys-shared-between-peers', package: core, file: 'dist/cjs/transports/clients/CommunicationClient.js',
    find: '`server:${otherPublicKey}`', replace: '`server:`', kills: [
      { id: 'session-keys.per-peer', problems: ['server keys for peer 1 are wrong in round 0', 'server keys for peer 2 are wrong in round 0', 'server keys for peer 1 are wrong in round 0', 'server keys for peer 1 are wrong in round 1', 'server keys for peer 2 are wrong in round 1', 'server keys for peer 1 are wrong in round 1', 'two peers share session keys', 'keys are wrong while cycling through 70 peers'] }
    ] },
  { id: 'logger-state-per-copy', package: core, file: 'dist/cjs/utils/Logger.js',
    find: "Symbol.for('@ecadlabs/beacon-sdk/logger-state')", replace: "Symbol('@ecadlabs/beacon-sdk/logger-state')", kills: [
      { id: 'logger.shared-state', problems: ['a second copy of beacon-core does not log through the logger set on the first'] }
    ] },
  { id: 'pong-from-any-origin', package: '@ecadlabs/beacon-transport-postmessage', file: 'dist/cjs/PostMessageTransport.js',
    find: 'event.origin !== beacon_core_1.windowRef.location.origin) {', replace: 'false) {', count: 2, kills: [
      { id: 'postmessage.pong-origin', problems: ['a pong from this window, another origin makes the extension look available', 'a pong without origin makes the extension look available'] }
    ] },
  { id: 'pong-from-any-window', package: '@ecadlabs/beacon-transport-postmessage', file: 'dist/cjs/PostMessageTransport.js',
    find: 'event.source !== beacon_core_1.windowRef ||', replace: 'false ||', count: 2, kills: [
      { id: 'postmessage.pong-origin', problems: ['a pong from another window, same origin makes the extension look available'] }
    ] },
  { id: 'ui-inlines-react-again', package: '@ecadlabs/beacon-ui', file: 'dist/cjs/index.js',
    find: '"use strict";var A=require("react/jsx-runtime")', replace: '"use strict";/* Minified React error */var A=require("react/jsx-runtime")', kills: [
      { id: 'ui.external-packages', problems: ['the cjs build contains React'] }
    ] },
  { id: 'matrix-legacy-prefix', package: matrix, file: 'dist/cjs/matrix-client/MatrixHttpClient.js',
    find: "'/_matrix/client/v3'", replace: "'/_matrix/client/r0'", kills: [
      { id: 'matrix.api-prefix', problems: ['client requests use r0'] }
    ] },
  { id: 'probe-every-relay-first', package: matrix, file: p2pClient,
    find: 'const FIRST_PROBE_COUNT = 2;', replace: 'const FIRST_PROBE_COUNT = 6;', kills: [
      { id: 'matrix.relay-probe.two-first', problems: ['6 of 6 healthy relays were probed before login'] }
    ] },
  { id: 'probe-never-widens', package: matrix, file: p2pClient,
    find: 'widen = resolve;', replace: 'widen = () => undefined;',
    kills: [
      { id: 'matrix.relay-probe.dead-first', problems: ['the dApp did not connect: Peer command timed out after 25000 ms: pairing', 'the dApp never logged in to a relay'] },
      { id: 'matrix.relay-probe.slow-first', problems: ['the dApp waited for a stalled relay', /login came \d+ ms after the first probe/] },
      { id: 'matrix.relay-probe.lying-first', problems: ['the dApp did not connect: Peer command timed out after 25000 ms: pairing', 'the dApp never logged in to a relay'] }
    ] },
  { id: 'probe-widens-after-a-minute', package: matrix, file: p2pClient,
    find: 'const PROBE_WIDEN_DELAY_MS = 1000;', replace: 'const PROBE_WIDEN_DELAY_MS = 60000;', kills: [
      { id: 'matrix.relay-probe.slow-first', problems: ['the dApp waited for a stalled relay', /login came \d+ ms after the first probe/] }
    ] },
  { id: 'renewal-without-backoff', package: matrix, file: matrixClient,
    find: 'const MAX_RENEWAL_BACKOFF_MS = 300000;', replace: 'const MAX_RENEWAL_BACKOFF_MS = 1;', kills: [
      { id: 'matrix.renewal.backoff', problems: [/\d+ login attempts in 28 seconds/, /login retried after \d+ ms/, /the wait did not grow: \d+(?:, \d+)* ms/] }
    ] },
  { id: 'renewal-ignores-server-wait', package: matrix, file: matrixClient,
    find: 'const MAX_RETRY_AFTER_MS = 3600000;', replace: 'const MAX_RETRY_AFTER_MS = 1;', kills: [
      { id: 'matrix.renewal.retry-after', problems: [/\d+ logins within 11 seconds although the relay asked for a 14 second wait: at \d+(?:, \d+)* ms/, /the next login came \d+ ms after the 429/] }
    ] },
  { id: 'deactivation-retried', package: matrix, file: matrixClient,
    find: "if (isRenewalFailure && getMatrixErrorCode(cause) === 'M_USER_DEACTIVATED') {", replace: 'if (false) {', kills: [
      { id: 'matrix.deactivation.stop', problems: [/\d+ login attempts after the account was deactivated/, 'no new SDK seed was stored for the next page load', 'the transport did not report NOT_CONNECTED'] }
    ] },
  { id: 'sync-filter-not-uploaded', package: matrix, file: matrixClient,
    find: 'this.prepareSyncFilter(response.user_id, isCurrent);', replace: 'void 0;', kills: [
      { id: 'matrix.sync-filter.upload', problems: ['the wallet uploaded no sync filter', 'no /sync request of the wallet named its filter', 'the dApp uploaded no sync filter', 'no /sync request of the dApp named its filter'] }
    ] },
  { id: 'sync-filter-drops-messages', package: matrix, file: 'dist/cjs/matrix-client/MatrixSyncFilter.js',
    find: "types: ['m.room.create', 'm.room.member', 'm.room.message'],", replace: "types: ['m.room.create', 'm.room.member'],",
    kills: [
      { id: 'matrix.sync-filter.upload', problems: ['pairing failed: Timeout: No answer to the permission request within 30000 ms', 'signing failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'the timeline filter drops m.room.message'] },
      { id: 'matrix.sync-filter.events-kept', problems: ['invite-with-room-state: pair and permission failed: Timeout: No answer to the permission request within 30000 ms', 'invite-with-room-state: sign failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-with-room-state: operation failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-with-room-state: sign after token renewal failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-with-room-state: sign after the relay forgot the filters failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-with-room-state: sign after a reload of the dApp failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-alone: pair and permission failed: Timeout: No answer to the permission request within 30000 ms', 'invite-alone: sign failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-alone: operation failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-alone: sign after token renewal failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-alone: sign after the relay forgot the filters failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!', 'invite-alone: sign after a reload of the dApp failed: NoAddressBeaconError: [NO_ADDRESS_ERROR]:No active account!'] }
    ] },
  { id: 'permissions-removed-by-account', package: core, file: 'dist/cjs/managers/PermissionManager.js',
    find: 'return this.storageManager.remove(predicate);',
    replace: 'const selected = (yield this.storageManager.getAll()).filter(predicate).map((row) => row.accountIdentifier); return this.storageManager.remove((row) => selected.includes(row.accountIdentifier));',
    kills: [
      { id: 'wallet.permissions.remove-peer', problems: ['removing dApp A also removed the permission of dApp B'] },
      { id: 'wallet.permissions.change-account', problems: ['changing the account of dApp A removed or changed the permission of dApp B'] }
    ] },
  { id: 'peer-removal-matches-one-sender-field', package: wallet, file: 'dist/cjs/client/WalletClient.js',
    find: 'const isRemoved = (permission) => peerIdsToRemove.includes(permission.senderId) ||', replace: 'const isRemoved = (permission) =>',
    kills: [
      { id: 'wallet.permissions.both-sender-ids', problems: ['a permission whose senderId names the removed dApp stayed in storage'] }
    ] },
  { id: 'wc-any-network-consented', package: wallet, file: walletTransport,
    find: 'const isConsentedNetwork = (pending, network) => {', replace: 'const isConsentedNetwork = (pending, network) => { return true;', kills: [
      { id: 'wc.consent-network', problems: ['a permission was stored for the refused response: mainnet:operation_request+sign, ghostnet:operation_request+sign'] }
    ] },
  { id: 'wc-several-required-chains-shown', package: wallet, file: walletTransport,
    find: 'if (required.length <= 1) {', replace: 'if (true) {', kills: [
      { id: 'wc.consent-network', problems: ['a proposal that requires two networks was shown to the wallet application'] }
    ] },
  { id: 'wc-approves-ungranted-methods', package: wallet, file: walletTransport,
    find: ']).filter((method) => grantedSet.has(method));', replace: ']);', kills: [
      { id: 'wc.granted-methods', problems: ['a sign-only grant approved tezos_send', 'a request for a method the session did not grant reached the wallet application: operation_request', 'tezos_send on a sign-only session was answered with: no answer'] }
    ] },
  { id: 'wc-ignores-required-methods', package: wallet, file: walletTransport,
    find: 'if (unsatisfiedRequired.length > 0) {', replace: 'if (false) {', kills: [
      { id: 'wc.granted-methods', problems: ['the wallet application got Error: Non conforming namespaces. approve() namespaces methods don\'t satisfy namespace methods for tezos:mainnet'] }
    ] },
  { id: 'wc-ack-token-not-compared', package: '@ecadlabs/beacon-transport-walletconnect', file: 'dist/cjs/communication-client/WalletConnectCommunicationClient.js',
    find: 'expected.token !== acknowledgement.token ||', replace: '', kills: [
      { id: 'wc.request-ack.correlation', problems: ['an acknowledgement with the wrong token was accepted', 'an acknowledgement for an unknown request was accepted', 'an acknowledgement without a token was accepted', 'an acknowledgement of the finished request, or one that mixes two requests, was accepted'] }
    ] },
  { id: 'wc-wallet-sends-legacy-ack', package: wallet, file: walletTransport,
    find: 'return (_a = pending.acknowledgement) !== null && _a !== void 0 ? _a : { id: ack.id };', replace: 'return { id: ack.id };', kills: [
      { id: 'wc.request-ack.end-to-end', problems: ['the dApp saw 0 acknowledgements for one request, none of them within five seconds and before the wallet answered'] }
    ] },
  { id: 'wc-account-change-not-checked', package: wallet, file: walletTransport,
    find: 'if (nonConforming) {', replace: 'if (false) {', kills: [
      { id: 'wc.account-change', problems: [
        'a change to another network failed with Error: Non conforming namespaces. update() namespaces chains don\'t satisfy required namespaces. Required: tezos:mainnet Approved: tezos:ghostnet',
        'a change to fewer methods failed with Error: Non conforming namespaces. update() namespaces methods don\'t satisfy namespace methods for tezos:mainnet'
      ] }
    ] },
  { id: 'wc-account-change-not-sent', package: wallet, file: walletTransport,
    find: 'if (deserialized.type === beacon_types_1.BeaconMessageType.ChangeAccountRequest) {', replace: 'if (false) {',
    kills: [
      { id: 'wc.account-change.fast-answer', problems: ['the dApp did not switch to the new account'] },
      { id: 'wc.account-change.dapp-offline', problems: ['the wallet sent no session update for the relay to hold', 'after the dApp returned, the wallet stores tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb and the dApp uses tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw'] },
      { id: 'wc.account-change.relay-refuses', problems: ['the wallet sent no session update for the relay to ignore', 'changeAccount() reported success although the relay never took the update', 'the wallet stores tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb'] }
    ] },
  { id: 'wc-account-change-waits-for-dapp', package: wallet, file: walletTransport,
    find: 'yield signClient.update({ topic, namespaces });', replace: 'yield (yield signClient.update({ topic, namespaces })).acknowledged();', kills: [
      { id: 'wc.account-change.fast-answer', problems: ['changeAccount() was still pending 15 seconds after the call', 'the wallet still stores tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw while the dApp already uses the new account'] },
      { id: 'wc.account-change.dapp-offline', problems: [/changeAccount\(\) was still pending three seconds after the relay took the update and ended after \d+ ms/] }
    ] },
  { id: 'wc-account-change-ignores-refusal', package: wallet, file: walletTransport,
    find: 'if (!current || current === previous) {', replace: 'if (false) {', kills: [
      { id: 'wc.account-change.relay-refuses', problems: ['changeAccount() reported success although the relay never took the update', 'the wallet stores tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb'] }
    ] }
]
