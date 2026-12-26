// Checks that need no relay. Each runs in its own process against the Beacon packages installed
// in a lane directory: `node local.ts <lane directory> <check id>` prints one JSON result.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type LocalOutcome = { status: 'pass' | 'fail' | 'not-applicable' | 'error'; detail: string; observed?: unknown }
type Sdk = { require: NodeJS.Require; directory: string }
type LocalCheck = { id: string; needsWindow?: boolean; run(sdk: Sdk): Promise<LocalOutcome> }

const verdict = (problems: string[], observed: unknown, passed: string): LocalOutcome =>
  problems.length ? { status: 'fail', detail: problems.join('; '), observed } : { status: 'pass', detail: passed, observed }
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const failure = async (action: () => unknown) => {
  try { await action(); return undefined } catch (error) { return error as Record<string, unknown> }
}

// The wire format of small, boundary and large messages. Recorded on 4.8.4, 4.8.5, 4.9.0 and
// the patched build: all four produce these strings.
const wireVectors: readonly { bytes: number; encodedLength: number; sha256: string }[] = [
  { bytes: 1023, encodedLength: 1403, sha256: '66b5afbe5c1b17a2' },
  { bytes: 1024, encodedLength: 1404, sha256: 'b2e93dcec7dbfed0' },
  { bytes: 5000, encodedLength: 6834, sha256: '6d4a5e01b7697e33' }
]
const sized = (bytes: number) => ({ p: 'x'.repeat(bytes - 8) })
const maxEncodedLength = 1024 * 1024
const maxSerializedBytes = Math.floor((maxEncodedLength * Math.log2(58)) / 8) - 4

export const localChecks: readonly LocalCheck[] = [
  {
    id: 'serializer.wire-format',
    async run({ require }) {
      const serializer = new (require('@ecadlabs/beacon-core').Serializer)()
      const problems: string[] = []
      const observed: Record<string, unknown> = {}
      const small = await serializer.serialize({ a: 1 })
      observed.small = small
      if (small !== 'XXz6ubUxoLaVCTG') problems.push('{"a":1} encodes to ' + small)
      for (const vector of wireVectors) {
        const message = sized(vector.bytes)
        const encoded: string = await serializer.serialize(message)
        const digest = sha256(encoded).slice(0, 16)
        observed[vector.bytes] = { encodedLength: encoded.length, sha256: digest }
        if (encoded.length !== vector.encodedLength || digest !== vector.sha256) problems.push(vector.bytes + ' byte message encodes differently')
        const decoded = await serializer.deserialize(encoded)
        if (JSON.stringify(decoded) !== JSON.stringify(message)) problems.push(vector.bytes + ' byte message does not round-trip')
      }
      const notString = await failure(() => serializer.deserialize(42))
      if (!notString) problems.push('a non-string payload was accepted')
      return verdict(problems, observed, 'Small, 1,023, 1,024 and 5,000 byte messages keep their released encoding and round-trip')
    }
  },
  {
    id: 'serializer.decode-bound',
    async run({ require }) {
      const core = require('@ecadlabs/beacon-core')
      const serializer = new core.Serializer()
      const problems: string[] = []
      const observed: Record<string, unknown> = {}
      for (const [label, length] of [['at', maxEncodedLength], ['above', maxEncodedLength + 1], ['far-above', 4 * maxEncodedLength]] as const) {
        const started = Date.now()
        const error = await failure(() => serializer.deserialize('2'.repeat(length)))
        const result = { name: String(error?.name), message: String(error?.message).slice(0, 80), operation: error?.operation, limit: error?.limit, size: error?.size, ms: Date.now() - started }
        observed[label] = result
        if (!error) { problems.push(length + ' characters of invalid text were accepted'); continue }
        const sizeError = result.name === 'SerializerSizeLimitError'
        if (label === 'at' && sizeError) problems.push('a string of exactly the limit was rejected for its size')
        if (label !== 'at') {
          if (!sizeError) problems.push(length + ' characters were decoded before being rejected (' + result.name + ': ' + result.message + ', ' + result.ms + ' ms)')
          else if (result.operation !== 'deserialize' || result.limit !== maxEncodedLength || result.size !== length) problems.push('the size error for ' + length + ' characters carries the wrong fields')
          else if (!(error instanceof core.SerializerSizeLimitError)) problems.push('the size error is not the exported SerializerSizeLimitError')
          else if (result.ms > 250) problems.push('rejecting ' + length + ' characters took ' + result.ms + ' ms')
        }
      }
      return verdict(problems, observed, 'A 1,048,576 character string is decoded; longer strings are rejected at once with SerializerSizeLimitError')
    }
  },
  {
    id: 'serializer.encode-bound',
    async run({ require }) {
      const core = require('@ecadlabs/beacon-core')
      const serializer = new core.Serializer()
      const problems: string[] = []
      const observed: Record<string, unknown> = { maxSerializedBytes }
      for (const [label, bytes] of [['below', maxSerializedBytes - 1], ['at', maxSerializedBytes], ['above', maxSerializedBytes + 1]] as const) {
        const message = sized(bytes)
        const started = Date.now()
        let encoded: string | undefined
        const error = await failure(async () => { encoded = await serializer.serialize(message) })
        const entry: Record<string, unknown> = { bytes, ms: Date.now() - started, encodedLength: encoded?.length, error: error ? String(error.name) + ': ' + String(error.message).slice(0, 80) : undefined }
        observed[label] = entry
        if (label === 'above') {
          if (!error) problems.push('a ' + bytes + ' byte message was serialized (' + encoded?.length + ' characters)')
          else if (error.name !== 'SerializerSizeLimitError' || error.operation !== 'serialize' || error.limit !== maxSerializedBytes || error.size !== bytes) problems.push('the size error for ' + bytes + ' bytes is wrong: ' + entry.error)
          continue
        }
        if (error || !encoded) { problems.push('a ' + bytes + ' byte message was refused: ' + entry.error); continue }
        if (encoded.length > maxEncodedLength) problems.push('a ' + bytes + ' byte message encodes to ' + encoded.length + ' characters, more than a peer accepts')
        const decodeStarted = Date.now()
        const decoded = await serializer.deserialize(encoded)
        entry.decodeMs = Date.now() - decodeStarted
        if (decoded?.p?.length !== message.p.length) problems.push('a ' + bytes + ' byte message does not round-trip')
      }
      return verdict(problems, observed, 'Messages of 767,812 and 767,813 bytes serialize and round-trip; 767,814 bytes is refused with SerializerSizeLimitError')
    }
  },
  {
    id: 'cryptobox.malformed-input',
    async run({ require }) {
      const utils = require('@ecadlabs/beacon-utils')
      const keys = await utils.getKeypairFromSeed('beacon-suite-cryptobox')
      const open = (payload: unknown) => utils.openCryptobox(payload, keys.publicKey, keys.secretKey)
      const sealed: string = await utils.sealCryptobox('hello', keys.publicKey)
      const bytes = Buffer.from(sealed, 'hex')
      const problems: string[] = []
      const observed: Record<string, string> = {}
      const flipped = Buffer.from(bytes)
      flipped[40]! ^= 1
      const malformed: [string, unknown][] = [
        ['empty string', ''], ['odd-length hex', sealed.slice(0, -1)], ['non-hex text', 'zz' + sealed.slice(2)],
        ...[0, 1, 31, 32, 40, 47].map(length => ['zero bytes x' + length, new Uint8Array(length)] as [string, unknown]),
        ['valid box cut to 47 bytes', bytes.subarray(0, 47)], ['valid box minus last byte', bytes.subarray(0, -1)],
        ['48 zero bytes', new Uint8Array(48)], ['one flipped bit', flipped]
      ]
      for (const [label, payload] of malformed) {
        const error = await failure(() => open(payload))
        observed[label] = error ? String(error.name) + ': ' + String(error.message) : 'opened'
        if (!error) problems.push(label + ' was opened')
        else if (error.message !== 'Decryption failed') problems.push(label + ' fails with "' + String(error.message) + '" instead of the uniform decryption error')
      }
      const valid: [string, unknown, string][] = [
        ['valid bytes', bytes, 'hello'], ['valid hex', sealed, 'hello'], ['valid upper-case hex', sealed.toUpperCase(), 'hello'],
        ['empty plaintext', await utils.sealCryptobox('', keys.publicKey), '']
      ]
      for (const [label, payload, expected] of valid) {
        let opened: unknown
        const error = await failure(async () => { opened = await open(payload) })
        observed[label] = error ? String(error.message) : JSON.stringify(opened)
        if (error || opened !== expected) problems.push(label + ' does not open: ' + observed[label])
      }
      return verdict(problems, observed, 'Malformed and truncated boxes all fail with "Decryption failed"; valid boxes open from bytes and from hex')
    }
  },
  {
    id: 'session-keys.per-peer',
    async run({ require }) {
      const core = require('@ecadlabs/beacon-core')
      const utils = require('@ecadlabs/beacon-utils')
      const ed25519 = require('@stablelib/ed25519')
      const session = require('@stablelib/x25519-session')
      type Pair = { publicKey: Uint8Array; secretKey: Uint8Array }
      type Keys = { send: Uint8Array; receive: Uint8Array }
      class Probe extends core.CommunicationClient {
        constructor(keys: Pair) { super(keys) }
        server(peer: string, own: Pair): Promise<Keys> { return this.createCryptoBoxServer(peer, own) }
        client(peer: string, own: Pair): Promise<Keys> { return this.createCryptoBoxClient(peer, own) }
        async unsubscribeFromEncryptedMessages() { /* not used */ }
        async unsubscribeFromEncryptedMessage() { /* not used */ }
        async sendMessage() { /* not used */ }
      }
      const expected = (role: 'server' | 'client', peer: Pair, own: Pair): Keys => (role === 'server' ? session.serverSessionKeys : session.clientSessionKeys)(
        { publicKey: ed25519.convertPublicKeyToX25519(own.publicKey), secretKey: ed25519.convertSecretKeyToX25519(own.secretKey) },
        ed25519.convertPublicKeyToX25519(peer.publicKey))
      const same = (left: Keys, right: Keys) => Buffer.compare(left.send, right.send) === 0 && Buffer.compare(left.receive, right.receive) === 0
      const pair = (seed: string): Promise<Pair> => utils.getKeypairFromSeed(seed)
      const own = await pair('beacon-suite-own')
      const probe = new Probe(own)
      const peers = await Promise.all(Array.from({ length: 70 }, (_unused, index) => pair('beacon-suite-peer-' + index)))
      const hex = (peer: Pair) => Buffer.from(peer.publicKey).toString('hex')
      const problems: string[] = []
      // Alternate between peers and roles: a key derived for one peer must never answer for another.
      for (const round of [0, 1]) {
        for (const index of [0, 1, 0, 2, 1]) {
          const peer = peers[index]!
          if (!same(await probe.server(hex(peer), own), expected('server', peer, own))) problems.push('server keys for peer ' + index + ' are wrong in round ' + round)
          if (!same(await probe.client(hex(peer), own), expected('client', peer, own))) problems.push('client keys for peer ' + index + ' are wrong in round ' + round)
        }
      }
      const toFirst = await probe.server(hex(peers[0]!), own)
      const toSecond = await probe.server(hex(peers[1]!), own)
      if (same(toFirst, toSecond)) problems.push('two peers share session keys')
      const fromFirst = await new Probe(peers[0]!).client(hex(own), peers[0]!)
      if (Buffer.compare(toFirst.send, fromFirst.receive) !== 0 || Buffer.compare(toFirst.receive, fromFirst.send) !== 0) problems.push('server and client sides do not agree')
      if (!same(await probe.server(hex(peers[0]!).toUpperCase(), own), expected('server', peers[0]!, own))) problems.push('an upper-case public key gives different keys')
      // More peers than the cache holds, then the first again.
      for (const peer of peers) if (!same(await probe.server(hex(peer), own), expected('server', peer, own))) { problems.push('keys are wrong while cycling through 70 peers'); break }
      if (!same(await probe.server(hex(peers[0]!), own), expected('server', peers[0]!, own))) problems.push('keys for the first peer are wrong after 70 other peers')
      // A new key pair must not see keys derived for the old one.
      const rotated = await pair('beacon-suite-own-rotated')
      if (!same(await probe.server(hex(peers[0]!), rotated), expected('server', peers[0]!, rotated))) problems.push('keys do not follow a new key pair')
      if (!same(await probe.server(hex(peers[0]!), own), expected('server', peers[0]!, own))) problems.push('keys for the first key pair changed after using a second one')
      const first = await probe.server(hex(peers[3]!), own)
      const second = await probe.server(hex(peers[3]!), own)
      const observed = { sameObjectReturnedTwice: first === second, peers: peers.length }
      return verdict(problems, observed, 'Session keys match an independent derivation for every peer, role and key pair, also past the cache size')
    }
  },
  {
    id: 'logger.shared-state',
    async run({ require }) {
      const entry = require.resolve('@ecadlabs/beacon-core')
      const first = require(entry)
      const seen: string[] = []
      const sink = (name: string, method: string) => { seen.push(name + ':' + method) }
      first.setLogger({ debug: sink, log: sink, warn: sink, error: sink, time: () => undefined, timeLog: () => undefined })
      first.setDebugEnabled(true)
      for (const key of Object.keys(require.cache)) if (key.includes(path.join('@ecadlabs', 'beacon-core'))) delete require.cache[key]
      const second = require(entry)
      new second.Logger('SecondCopy').log('ping')
      const problems: string[] = []
      if (second === first) problems.push('the second copy of beacon-core is the first one')
      if (!seen.includes('SecondCopy:ping')) problems.push('a second copy of beacon-core does not log through the logger set on the first')
      if (second.getDebugEnabled() !== true) problems.push('a second copy of beacon-core does not see the debug flag set on the first')
      second.setDebugEnabled(false)
      if (first.getDebugEnabled() !== false) problems.push('the first copy does not see the debug flag cleared on the second')
      return verdict(problems, { seen }, 'Two copies of beacon-core share one logger and one debug flag')
    }
  },
  {
    id: 'ui.external-packages',
    async run({ require, directory }) {
      const root = path.join(directory, 'node_modules', '@ecadlabs', 'beacon-ui')
      const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; types?: string }
      const problems: string[] = []
      const observed: Record<string, unknown> = { bundle: existsSync(path.join(root, 'dist', 'bundle.js')) }
      if (observed.bundle) problems.push('dist/bundle.js is shipped')
      for (const format of ['cjs', 'esm']) {
        const source = readFileSync(path.join(root, 'dist', format, 'index.js'), 'utf8')
        const react = source.split('Minified React error').length - 1
        const core = source.split('beaconSdkDebugEnabled').length - 1
        observed[format] = { bytes: source.length, reactCopies: react, beaconCoreCopies: core }
        if (react > 0) problems.push('the ' + format + ' build contains React')
        if (core > 0) problems.push('the ' + format + ' build contains beacon-core')
      }
      for (const name of ['react', 'react-dom', '@ecadlabs/beacon-core', '@ecadlabs/beacon-types']) {
        if (!manifest.dependencies?.[name]) problems.push(name + ' is not a declared dependency')
      }
      if (!manifest.types || !existsSync(path.join(root, manifest.types))) problems.push('the types entry is missing')
      const ui = require('@ecadlabs/beacon-ui')
      const loaded = Object.keys(require.cache)
      const reactModules = loaded.filter(file => file.includes(path.join('node_modules', 'react') + path.sep)).length
      const coreModules = loaded.filter(file => file.endsWith(path.join('beacon-core', 'dist', 'cjs', 'index.js'))).length
      Object.assign(observed, { exports: Object.keys(ui).length, reactModulesLoaded: reactModules, beaconCoreEntriesLoaded: coreModules })
      if (reactModules === 0) problems.push('loading beacon-ui does not load the installed react package')
      if (coreModules !== 1) problems.push('loading beacon-ui does not load the installed beacon-core package')
      for (const name of ['openAlert', 'closeAlerts', 'openToast', 'closeToast']) if (typeof ui[name] !== 'function') problems.push('export ' + name + ' is missing')
      return verdict(problems, observed, 'beacon-ui ships no bundle.js and loads react and the Beacon packages from the installation')
    }
  },
  {
    id: 'postmessage.pong-origin',
    needsWindow: true,
    async run({ require }) {
      const { PostMessageTransport } = require('@ecadlabs/beacon-transport-postmessage')
      const page = (globalThis as unknown as { window: EventTarget & { location: URL } }).window
      const other = new EventTarget()
      const pong = { target: 'toPage', payload: 'pong' }
      const probe = async (label: string, event: Record<string, unknown> | undefined) => {
        const available: Promise<boolean> = PostMessageTransport.isAvailable()
        if (event) setTimeout(() => page.dispatchEvent(Object.assign(new Event('message'), event)), 20)
        // Released versions never settle without a pong: report that as "no answer".
        return [label, await Promise.race([available, new Promise<string>(resolve => setTimeout(() => resolve('no answer'), 1500))])] as const
      }
      const origin = page.location.origin
      const results = Object.fromEntries([
        await probe('pong from another window and origin', { data: pong, source: other, origin: 'https://attacker.example' }),
        await probe('pong from another window, same origin', { data: pong, source: other, origin }),
        await probe('pong from this window, another origin', { data: pong, source: page, origin: 'https://attacker.example' }),
        await probe('pong without origin', { data: pong, source: page }),
        await probe('no pong', undefined),
        await probe('pong from this window and origin', { data: pong, source: page, origin })
      ])
      const problems: string[] = []
      for (const [label, value] of Object.entries(results)) {
        if (label === 'pong from this window and origin') { if (value !== true) problems.push('the extension\'s own pong is not accepted') } else if (value === true) problems.push('a ' + label + ' makes the extension look available')
        else if (value !== false) problems.push('with ' + label + ' the probe never settles')
      }
      return verdict(problems, results, 'Only a pong from the page\'s own window and origin reports an extension; every other case settles false')
    }
  }
]

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, id] = process.argv.slice(2)
  const check = localChecks.find(candidate => candidate.id === id)
  if (!directory || !check) throw new Error('Usage: local.ts <lane directory> <check id>')
  const output = process.stdout.write.bind(process.stdout)
  // The SDK logs to the console; keep stdout for the result.
  for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) console[method] = () => undefined
  if (check.needsWindow) {
    const page = new EventTarget()
    Object.assign(page, { location: new URL('https://dapp.example/app'), postMessage: () => undefined, navigator: globalThis.navigator })
    Object.assign(globalThis, { window: page })
  }
  const require = createRequire(path.join(path.resolve(directory), 'package.json'))
  let outcome: LocalOutcome
  try {
    outcome = await check.run({ require, directory: path.resolve(directory) })
  } catch (error) {
    outcome = { status: 'error', detail: 'The check threw: ' + (error instanceof Error ? error.stack ?? error.message : String(error)).slice(0, 1500) }
  }
  output(JSON.stringify(outcome) + '\n')
  process.exit(0)
}
