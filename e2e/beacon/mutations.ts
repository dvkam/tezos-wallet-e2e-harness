// Mutation controls: each entry undoes one patched behaviour in a copy of the installed remote
// packages. The checks named in `kills` must then fail. A check that still passes on a mutant
// cannot detect the regression it is meant to catch. `find` must match the compiled CommonJS
// file exactly `count` times; when the SDK changes that text, the control is reported as stale.
export type Mutation = {
  id: string
  package: string
  file: string
  find: string
  replace: string
  count?: number
  kills: readonly string[]
}

const core = '@ecadlabs/beacon-core'
const matrix = '@ecadlabs/beacon-transport-matrix'
const wallet = '@ecadlabs/beacon-wallet'
const matrixClient = 'dist/cjs/matrix-client/MatrixClient.js'
const p2pClient = 'dist/cjs/communication-client/P2PCommunicationClient.js'
const walletTransport = 'dist/cjs/transports/WalletWalletConnectTransport.js'

export const mutations: readonly Mutation[] = [
  { id: 'serializer-changes-wire-format', package: core, file: 'dist/cjs/Serializer.js',
    find: 'const str = JSON.stringify(message);', replace: "const str = JSON.stringify(message) + ' ';", kills: ['serializer.wire-format'] },
  { id: 'serializer-decodes-any-length', package: core, file: 'dist/cjs/Serializer.js',
    find: 'if (encoded.length > maxEncodedLength) {', replace: 'if (false) {', kills: ['serializer.decode-bound'] },
  { id: 'serializer-encodes-any-size', package: core, file: 'dist/cjs/Serializer.js',
    find: 'if (bytes.length > maxSerializedBytes) {', replace: 'if (false) {', kills: ['serializer.encode-bound'] },
  { id: 'cryptobox-skips-length-check', package: '@ecadlabs/beacon-utils', file: 'dist/cjs/utils/crypto.js',
    find: 'if (bytesPayload.length < 32 + exports.secretbox_MACBYTES) {', replace: 'if (false) {', kills: ['cryptobox.malformed-input'] },
  { id: 'session-keys-shared-between-peers', package: core, file: 'dist/cjs/transports/clients/CommunicationClient.js',
    find: '`server:${otherPublicKey}`', replace: '`server:`', kills: ['session-keys.per-peer'] },
  { id: 'logger-state-per-copy', package: core, file: 'dist/cjs/utils/Logger.js',
    find: "Symbol.for('@ecadlabs/beacon-sdk/logger-state')", replace: "Symbol('@ecadlabs/beacon-sdk/logger-state')", kills: ['logger.shared-state'] },
  { id: 'pong-from-any-origin', package: '@ecadlabs/beacon-transport-postmessage', file: 'dist/cjs/PostMessageTransport.js',
    find: 'event.origin !== beacon_core_1.windowRef.location.origin) {', replace: 'false) {', count: 2, kills: ['postmessage.pong-origin'] },
  { id: 'pong-from-any-window', package: '@ecadlabs/beacon-transport-postmessage', file: 'dist/cjs/PostMessageTransport.js',
    find: 'event.source !== beacon_core_1.windowRef ||', replace: 'false ||', count: 2, kills: ['postmessage.pong-origin'] },
  { id: 'ui-inlines-react-again', package: '@ecadlabs/beacon-ui', file: 'dist/cjs/index.js',
    find: '"use strict";var A=require("react/jsx-runtime")', replace: '"use strict";/* Minified React error */var A=require("react/jsx-runtime")', kills: ['ui.external-packages'] },
  { id: 'matrix-legacy-prefix', package: matrix, file: 'dist/cjs/matrix-client/MatrixHttpClient.js',
    find: "'/_matrix/client/v3'", replace: "'/_matrix/client/r0'", kills: ['matrix.api-prefix'] },
  { id: 'probe-every-relay-first', package: matrix, file: p2pClient,
    find: 'const FIRST_PROBE_COUNT = 2;', replace: 'const FIRST_PROBE_COUNT = 6;', kills: ['matrix.relay-probe.two-first'] },
  { id: 'probe-never-widens', package: matrix, file: p2pClient,
    find: 'widen = resolve;', replace: 'widen = () => undefined;',
    kills: ['matrix.relay-probe.dead-first', 'matrix.relay-probe.slow-first', 'matrix.relay-probe.lying-first'] },
  { id: 'probe-widens-after-a-minute', package: matrix, file: p2pClient,
    find: 'const PROBE_WIDEN_DELAY_MS = 1000;', replace: 'const PROBE_WIDEN_DELAY_MS = 60000;', kills: ['matrix.relay-probe.slow-first'] },
  { id: 'renewal-without-backoff', package: matrix, file: matrixClient,
    find: 'const MAX_RENEWAL_BACKOFF_MS = 300000;', replace: 'const MAX_RENEWAL_BACKOFF_MS = 1;', kills: ['matrix.renewal.backoff'] },
  { id: 'renewal-ignores-server-wait', package: matrix, file: matrixClient,
    find: 'const MAX_RETRY_AFTER_MS = 3600000;', replace: 'const MAX_RETRY_AFTER_MS = 1;', kills: ['matrix.renewal.retry-after'] },
  { id: 'deactivation-retried', package: matrix, file: matrixClient,
    find: "if (isRenewalFailure && getMatrixErrorCode(cause) === 'M_USER_DEACTIVATED') {", replace: 'if (false) {', kills: ['matrix.deactivation.stop'] },
  { id: 'sync-filter-not-uploaded', package: matrix, file: matrixClient,
    find: 'this.prepareSyncFilter(response.user_id, isCurrent);', replace: 'void 0;', kills: ['matrix.sync-filter.upload'] },
  { id: 'sync-filter-drops-messages', package: matrix, file: 'dist/cjs/matrix-client/MatrixSyncFilter.js',
    find: "types: ['m.room.create', 'm.room.member', 'm.room.message'],", replace: "types: ['m.room.create', 'm.room.member'],",
    kills: ['matrix.sync-filter.upload', 'matrix.sync-filter.events-kept'] },
  { id: 'permissions-removed-by-account', package: core, file: 'dist/cjs/managers/PermissionManager.js',
    find: 'return this.storageManager.remove(predicate);',
    replace: 'const selected = (yield this.storageManager.getAll()).filter(predicate).map((row) => row.accountIdentifier); return this.storageManager.remove((row) => selected.includes(row.accountIdentifier));',
    kills: ['wallet.permissions.remove-peer', 'wallet.permissions.change-account'] },
  { id: 'peer-removal-matches-one-sender-field', package: wallet, file: 'dist/cjs/client/WalletClient.js',
    find: 'const isRemoved = (permission) => peerIdsToRemove.includes(permission.senderId) ||', replace: 'const isRemoved = (permission) =>',
    kills: ['wallet.permissions.both-sender-ids'] },
  { id: 'wc-any-network-consented', package: wallet, file: walletTransport,
    find: 'const isConsentedNetwork = (pending, network) => {', replace: 'const isConsentedNetwork = (pending, network) => { return true;', kills: ['wc.consent-network'] },
  { id: 'wc-several-required-chains-shown', package: wallet, file: walletTransport,
    find: 'if (required.length <= 1) {', replace: 'if (true) {', kills: ['wc.consent-network'] },
  { id: 'wc-approves-ungranted-methods', package: wallet, file: walletTransport,
    find: ']).filter((method) => grantedSet.has(method));', replace: ']);', kills: ['wc.granted-methods'] },
  { id: 'wc-ignores-required-methods', package: wallet, file: walletTransport,
    find: 'if (unsatisfiedRequired.length > 0) {', replace: 'if (false) {', kills: ['wc.granted-methods'] },
  { id: 'wc-ack-token-not-compared', package: '@ecadlabs/beacon-transport-walletconnect', file: 'dist/cjs/communication-client/WalletConnectCommunicationClient.js',
    find: 'expected.token !== acknowledgement.token ||', replace: '', kills: ['wc.request-ack.correlation'] },
  { id: 'wc-wallet-sends-legacy-ack', package: wallet, file: walletTransport,
    find: 'return (_a = pending.acknowledgement) !== null && _a !== void 0 ? _a : { id: ack.id };', replace: 'return { id: ack.id };', kills: ['wc.request-ack.end-to-end'] },
  { id: 'wc-account-change-not-checked', package: wallet, file: walletTransport,
    find: 'if (nonConforming) {', replace: 'if (false) {', kills: ['wc.account-change'] },
  { id: 'wc-account-change-not-sent', package: wallet, file: walletTransport,
    find: 'if (deserialized.type === beacon_types_1.BeaconMessageType.ChangeAccountRequest) {', replace: 'if (false) {',
    // The first two are known failures on the pinned build and fail with or without this edit. The
    // control becomes a real one when their records are removed.
    kills: ['wc.account-change.fast-answer', 'wc.account-change.dapp-offline', 'wc.account-change.relay-refuses'] }
]
