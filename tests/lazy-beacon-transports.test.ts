import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  dappClientFile, lazyBeaconTransports, lazyPairingInfo, lazySignClient, LazyBeaconTransportError, transformBeaconModule, walletConnectClientFile
} from '../scripts/lazy-beacon-transports.ts'

// The installed lane, plus any other installations named in BEACON_LANE_DIRECTORIES (separated
// by the path delimiter). consumer:check runs this file inside each lane's own installation.
const installations = [process.cwd(), ...(process.env.BEACON_LANE_DIRECTORIES ?? '').split(path.delimiter).filter(Boolean)]
const read = (root: string, file: string) => readFileSync(path.join(root, file), 'utf8')
const version = (root: string) => JSON.parse(read(root, 'node_modules/@ecadlabs/beacon-dapp/package.json')).version as string
const signClient = read(process.cwd(), walletConnectClientFile)
const dappClient = read(process.cwd(), dappClientFile)
const message = (action: () => unknown) => {
  try { action() } catch (error) { assert.ok(error instanceof LazyBeaconTransportError, String(error)); return error.message }
  assert.fail('expected the edit to be refused')
}
const prefix = (file: string) => 'lazy-beacon-transports cannot edit ' + file.slice('/node_modules/'.length) + ': expected '
const suffix = '. Update scripts/lazy-beacon-transports.ts for this Beacon version.'

for (const root of installations) {
  test('the sign-client import of ' + version(root) + ' in ' + root + ' becomes one dynamic import and nothing else changes', () => {
    const source = read(root, walletConnectClientFile)
    const result = lazySignClient(source)
    const before = source.split(/\r?\n/)
    const after = result.split(/\r?\n/)
    assert.equal(after.length, before.length)
    assert.deepEqual(before.filter(line => !after.includes(line)), ["import Client from '@walletconnect/sign-client';"])
    const added = after.filter(line => !before.includes(line))
    assert.deepEqual(added.map(line => line.trim()), ["const { default: Client } = await import('@walletconnect/sign-client');"])
    const position = after.indexOf(added[0]!)
    assert.match(after[position - 1]!, /^\s+try \{$/)
    assert.match(after.slice(0, position).reverse().find(line => /initSignClientWithTimeout\(/.test(line)) ?? '', /^\s+async initSignClientWithTimeout\(/)
    assert.ok(after.slice(position).some(line => /\bClient\.init\(/.test(line)))
    assert.equal(transformBeaconModule(source, root + walletConnectClientFile + '?v=1'), result)
  })

  test('the Matrix pairing data of ' + version(root) + ' in ' + root + ' is wrapped in createLazyPromise and nothing else changes', () => {
    const source = read(root, dappClientFile)
    const result = lazyPairingInfo(source)
    const opened = result.replace('const p2pPeerInfo = createLazyPromise(() => ', 'const p2pPeerInfo = ')
    assert.notEqual(opened, result)
    const restored = opened.replace(/^( +)\}\)\)(;\r?\n\1const (?:walletConnectPeerInfo|postmessagePeerInfo) = )/m, '$1})$2')
    assert.equal(restored, source)
    const wrapped = /const p2pPeerInfo = createLazyPromise\(\(\) => ([\s\S]*?)\n +const (?:walletConnectPeerInfo|postmessagePeerInfo) = /.exec(result)![1]!
    assert.match(wrapped, /^(?:new Promise|attempt\.information)\(/)
    assert.ok(wrapped.includes('await p2pTransport.connect()'))
    assert.equal(transformBeaconModule(source, (root + dappClientFile).replaceAll('/', '\\')), result)
  })
}

test('other modules are left alone', () => {
  assert.equal(transformBeaconModule('export const a = 1', '/app/node_modules/@ecadlabs/beacon-dapp/dist/esm/index.js'), undefined)
  assert.equal(transformBeaconModule(signClient, '/app/src/WalletConnectCommunicationClient.js'), undefined)
})

test('a changed sign-client import is reported with what is there instead', () => {
  const file = walletConnectClientFile
  const renamed = signClient.replace("import Client from '@walletconnect/sign-client';", "import SignClient from '@walletconnect/sign-client';")
  assert.match(message(() => lazySignClient(renamed)), /expected the line `import Client from '@walletconnect\/sign-client';`, found line \d+: import SignClient from '@walletconnect\/sign-client';\. Update/)
  const gone = signClient.replace(/^import Client from '@walletconnect\/sign-client';\r?\n/m, '')
  assert.equal(message(() => lazySignClient(gone)), prefix(file) + "the line `import Client from '@walletconnect/sign-client';`, found no import of @walletconnect/sign-client" + suffix)
  const alreadyLazy = lazySignClient(signClient)
  for (const second of [
    "import { version } from '@walletconnect/sign-client';", "export * from '@walletconnect/sign-client';",
    'import { SignClient } from "@walletconnect/sign-client/dist/index.es.js";', "import('@walletconnect/sign-client');"
  ]) {
    const twice = signClient.replace("import Client from '@walletconnect/sign-client';", '$&\n' + second)
    assert.match(message(() => lazySignClient(twice)), /expected one mention of @walletconnect\/sign-client, its import, found another that may load it with the page \(line \d+: (?:import|export)/, second)
  }
  assert.match(message(() => lazySignClient(alreadyLazy)), /found a dynamic import, so Beacon already loads sign-client lazily and this edit is no longer needed \(line \d+: const \{ default: Client \} = await import/)
})

test('unexpected uses of the sign-client class are listed by line', () => {
  const second = signClient.replace(/(\bClient\.init\([^\n]*\n)/, '$1const other = Client.name;\n')
  assert.match(message(() => lazySignClient(second)), /expected exactly one use of `Client` besides its import \(the Client\.init call\), found 2 uses \(line \d+: .*Client\.init\(.* \| line \d+: const other = Client\.name;\)/)
  const renamedCall = signClient.replace(/\bClient\.init\(/, 'Client.create(')
  assert.match(message(() => lazySignClient(renamedCall)), /expected the single use of `Client` to be `Client\.init\(`, found line \d+: .*Client\.create\(/)
})

test('a moved or restructured initSignClientWithTimeout is reported', () => {
  const renamed = signClient.replace('async initSignClientWithTimeout(', 'async startSignClient(')
  assert.match(message(() => lazySignClient(renamed)), /expected a method `async initSignClientWithTimeout\(\.\.\.\) \{` that reaches `try \{` before any other block, found (line \d+: .*initSignClientWithTimeout\(|no initSignClientWithTimeout)/)
  const blockFirst = signClient.replace(/(async initSignClientWithTimeout\([^)]*\) \{)/, '$1\n        if (relayUrl) { relayUrl = String(relayUrl); }')
  assert.match(message(() => lazySignClient(blockFirst)), /that reaches `try \{` before any other block, found line \d+: .*initSignClientWithTimeout\(/)
})

test('a Client.init call outside the block that gets the dynamic import is reported', () => {
  // `Client` only exists in the first try block after the edit. Anywhere else the call would throw a ReferenceError at run time.
  const method = /^( +)async initSignClientWithTimeout\([^)]*\) \{\r?\n/m
  const without = signClient.replace(/\bClient\.init\(/, 'this.startClient(')
  const outside = /expected `Client\.init\(` inside the first try block of initSignClientWithTimeout, found it outside that block \(line \d+: .*Client\.init\(/
  const places = {
    'an earlier method': without.replace(method, '$1async startClient(options) {\n$1    return Client.init(options);\n$1}\n$&'),
    'the same method before the block': without.replace(method, '$&$1    const early = Client.init();\n'),
    'the finally block': without.replace(/(async initSignClientWithTimeout[\s\S]*?\bfinally \{\r?\n)/, '$1Client.init();\n'),
    'the finally block after an empty block': without.replace(/(async initSignClientWithTimeout[\s\S]*?)^( +)try \{\r?\n[\s\S]*?\bfinally \{\r?\n/m, '$1$2try {\n$2}\n$2finally {\n$2    Client.init();\n'),
    'a later method': without.replace(/^( +)async getSignClient\(\) \{/m, '$1async startClient(options) {\n$1    return Client.init(options);\n$1}\n$&')
  }
  for (const [place, code] of Object.entries(places)) {
    assert.equal(code.match(/\bClient\.init\(/g)?.length, 1, place)
    assert.match(message(() => lazySignClient(code)), outside, place)
  }
})

test('a changed pairing statement is reported with what is there instead', () => {
  const file = dappClientFile
  const noHelper = dappClient.replace(/^const createLazyPromise = /m, 'const makeLazyPromise = ')
  assert.match(message(() => lazyPairingInfo(noHelper)), /expected the helper `const createLazyPromise = `, found line \d+: /)
  const renamed = dappClient.replace('const p2pPeerInfo = ', 'const matrixPeerInfo = ')
  assert.equal(message(() => lazyPairingInfo(renamed)), prefix(file) + 'exactly one `const p2pPeerInfo = `, found none' + suffix)
  const otherStart = dappClient.replace(/const p2pPeerInfo = (?:new Promise|attempt\.information)\(/, 'const p2pPeerInfo = pairing.start(')
  assert.match(message(() => lazyPairingInfo(otherStart)), /expected `const p2pPeerInfo = new Promise\(` or `const p2pPeerInfo = attempt\.information\(`, found line \d+: const p2pPeerInfo = pairing\.start\(/)
  const noConnect = dappClient.replace('await p2pTransport.connect()', 'await p2pTransport.open()')
  assert.match(message(() => lazyPairingInfo(noConnect)), /expected `await p2pTransport\.connect\(\)` inside the p2pPeerInfo initializer, found an initializer without it \(line \d+: const p2pPeerInfo = /)
  const otherNext = dappClient.replace(/const walletConnectPeerInfo = createLazyPromise\(|const postmessagePeerInfo = attempt\.information\(/, 'const postmessagePeerInfo = later(')
  assert.match(message(() => lazyPairingInfo(otherNext)), /to be followed by `const walletConnectPeerInfo = createLazyPromise\(` or `const postmessagePeerInfo = attempt\.information\(`, found line \d+: const postmessagePeerInfo = later\(/)
  assert.match(message(() => lazyPairingInfo(lazyPairingInfo(dappClient))), /found createLazyPromise, so Beacon already defers the Matrix connection and this edit is no longer needed/)
})

test('the plugin stops the build on a refused edit and on a Beacon build that skips its files', () => {
  const context = { error(text: string): never { throw new Error('build stopped: ' + text) } }
  const hooks = () => {
    const plugin = lazyBeaconTransports() as unknown as {
      apply: string
      buildStart(this: typeof context): void
      transform(this: typeof context, code: string, id: string): { code: string; map: null } | undefined
      buildEnd(this: typeof context, error?: Error): void
    }
    plugin.buildStart.call(context)
    return plugin
  }
  const plugin = hooks()
  assert.equal(plugin.apply, 'build')
  assert.equal(plugin.transform.call(context, 'export {}', '/app/src/main.ts'), undefined)
  plugin.buildEnd.call(context)
  assert.deepEqual(plugin.transform.call(context, signClient, '/app' + walletConnectClientFile), { code: lazySignClient(signClient), map: null })
  assert.throws(() => plugin.buildEnd.call(context), /build stopped: lazy-beacon-transports: the build bundled Beacon but never loaded @ecadlabs\/beacon-dapp\/dist\/esm\/dapp-client\/DAppClient\.js\. The package layout changed\./)
  plugin.buildEnd.call(context, new Error('another build error wins'))
  assert.deepEqual(plugin.transform.call(context, dappClient, '/app' + dappClientFile), { code: lazyPairingInfo(dappClient), map: null })
  plugin.buildEnd.call(context)
  // A second build with the same plugin starts from nothing.
  plugin.buildStart.call(context)
  plugin.buildEnd.call(context)
  plugin.transform.call(context, dappClient, '/app' + dappClientFile)
  assert.throws(() => plugin.buildEnd.call(context), /never loaded @ecadlabs\/beacon-transport-walletconnect/)

  const moved = hooks()
  assert.equal(moved.transform.call(context, 'export {}', '/app/node_modules/@ecadlabs/beacon-dapp/dist/esm/client/DAppClient.js'), undefined)
  assert.throws(() => moved.buildEnd.call(context), /never loaded @ecadlabs\/beacon-dapp\/dist\/esm\/dapp-client\/DAppClient\.js or @ecadlabs\/beacon-transport-walletconnect\/dist\/esm\/communication-client\/WalletConnectCommunicationClient\.js/)

  const refused = hooks()
  assert.throws(() => refused.transform.call(context, dappClient.replace('const p2pPeerInfo = ', 'const matrixPeerInfo = '), '/app' + dappClientFile),
    /^Error: build stopped: lazy-beacon-transports cannot edit @ecadlabs\/beacon-dapp\/dist\/esm\/dapp-client\/DAppClient\.js: expected exactly one `const p2pPeerInfo = `, found none\. Update/)
})
