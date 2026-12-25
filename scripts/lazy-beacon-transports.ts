// Build-time edits to two Beacon files, so the test pages load faster:
//   1. WalletConnectCommunicationClient.js imports @walletconnect/sign-client when a WalletConnect
//      client is first initialised, not when the page loads. On 4.9.0-ecad this saves nothing,
//      because the package's index.js imports sign-client statically as well.
//   2. DAppClient.js connects the Matrix transport when the pairing data is first read, not when
//      pairing starts.
// Beacon does neither by itself up to 4.9.0-ecad and taquito-patches ffe3153e. vite.config.ts
// applies the edits to the released lanes only; the remote lane bundles its SDK unchanged. The
// edits match the compiled text of specific SDK versions. Every step that does not find what it expects
// stops the build with a message that names the file, the expectation and what is there instead,
// and a build that bundles Beacon without passing through both files fails as well.
import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'

export const walletConnectClientFile = '/node_modules/@ecadlabs/beacon-transport-walletconnect/dist/esm/communication-client/WalletConnectCommunicationClient.js'
export const dappClientFile = '/node_modules/@ecadlabs/beacon-dapp/dist/esm/dapp-client/DAppClient.js'

const signClientImport = /^import Client from '@walletconnect\/sign-client';\r?\n/m
const initialization = /(async initSignClientWithTimeout\([^)]*\) \{[^{}]*?\btry \{)(\r?\n)( +)/
const lazySignClientImport = "const { default: Client } = await import('@walletconnect/sign-client');"
const pairingInfo = /^( +)const p2pPeerInfo = ((?:new Promise|attempt\.information)\([^\r\n]*\r?\n[\s\S]*?^\1\}\))(;\r?\n\1const (?:walletConnectPeerInfo = createLazyPromise|postmessagePeerInfo = attempt\.information)\()/m

export class LazyBeaconTransportError extends Error {}

// The remote lane tests unreleased SDK code. No plugin in vite.config.ts may rewrite that code.
export function usesSourceBuiltSdk(manifestFile = 'package.json'): boolean {
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { dependencies: Record<string, string> }
  return manifest.dependencies['@ecadlabs/beacon-dapp']?.startsWith('file:') ?? false
}

function fail(file: string, expected: string, found: string): never {
  throw new LazyBeaconTransportError(
    'lazy-beacon-transports cannot edit ' + file.slice('/node_modules/'.length) + ': expected ' + expected + ', found ' + found +
    '. Update scripts/lazy-beacon-transports.ts for this Beacon version.')
}
const lines = (code: string, pattern: RegExp) => code.split(/\r?\n/)
  .flatMap((line, index) => pattern.test(line) ? ['line ' + (index + 1) + ': ' + line.trim().slice(0, 120)] : [])
const listed = (found: string[], none: string) => found.length ? found.slice(0, 4).join(' | ') + (found.length > 4 ? ' | and ' + (found.length - 4) + ' more' : '') : none

/** Replace the static sign-client import with a dynamic import inside initSignClientWithTimeout. */
export function lazySignClient(code: string): string {
  const file = walletConnectClientFile
  if (!signClientImport.test(code)) {
    const mentions = lines(code, /@walletconnect\/sign-client/)
    if (mentions.some(line => /\bimport\(/.test(line))) fail(file, "the static line `import Client from '@walletconnect/sign-client';`", 'a dynamic import, so Beacon already loads sign-client lazily and this edit is no longer needed (' + listed(mentions, '') + ')')
    fail(file, "the line `import Client from '@walletconnect/sign-client';`", listed(mentions, 'no import of @walletconnect/sign-client'))
  }
  const withoutImport = code.replace(signClientImport, '')
  const others = lines(withoutImport, /@walletconnect\/sign-client/)
  if (others.length) fail(file, 'one mention of @walletconnect/sign-client, its import', 'another that may load it with the page (' + listed(others, '') + ')')
  const uses = lines(withoutImport, /\bClient\b/)
  const count = withoutImport.match(/\bClient\b/g)?.length ?? 0
  if (count !== 1) fail(file, 'exactly one use of `Client` besides its import (the Client.init call)', count + ' uses (' + listed(uses, 'none') + ')')
  const use = /\bClient\.init\(/.exec(withoutImport)
  if (!use) fail(file, 'the single use of `Client` to be `Client.init(`', listed(uses, 'none'))
  const start = initialization.exec(withoutImport)
  if (!start) {
    const method = lines(withoutImport, /\binitSignClientWithTimeout\(/)
    fail(file, 'a method `async initSignClientWithTimeout(...) {` that reaches `try {` before any other block', listed(method, 'no initSignClientWithTimeout'))
  }
  // The dynamic import declares `Client` for this try block only, so the call must be in it.
  const blockStart = start.index + start[0].length
  const blockEnd = withoutImport.indexOf('\n' + /( *)try \{$/.exec(start[1]!)![1] + '}', start.index + start[1]!.length)
  if (use.index < blockStart || use.index > blockEnd) fail(file, '`Client.init(` inside the first try block of initSignClientWithTimeout', 'it outside that block (' + listed(uses, 'none') + ')')
  return withoutImport.replace(initialization, '$1$2$3' + lazySignClientImport + '$2$3')
}

/** Wrap the Matrix pairing data in createLazyPromise, so reading it starts the connection. */
export function lazyPairingInfo(code: string): string {
  const file = dappClientFile
  if (!/^const createLazyPromise = /m.test(code)) fail(file, 'the helper `const createLazyPromise = `', listed(lines(code, /createLazyPromise/), 'no createLazyPromise'))
  const declarations = lines(code, /\bconst p2pPeerInfo = /)
  if (declarations.length !== 1) fail(file, 'exactly one `const p2pPeerInfo = `', listed(declarations, 'none'))
  if (/\bconst p2pPeerInfo = createLazyPromise\(/.test(code)) fail(file, 'an eager `const p2pPeerInfo = new Promise(` or `attempt.information(`', 'createLazyPromise, so Beacon already defers the Matrix connection and this edit is no longer needed (' + declarations[0] + ')')
  const pairing = pairingInfo.exec(code)
  if (!pairing) {
    if (!/\bconst p2pPeerInfo = (?:new Promise|attempt\.information)\(/.test(code)) fail(file, '`const p2pPeerInfo = new Promise(` or `const p2pPeerInfo = attempt.information(`', declarations[0]!)
    const next = lines(code, /\bconst (?:walletConnectPeerInfo|postmessagePeerInfo) = /)
    fail(file, 'the p2pPeerInfo statement to end with `})` at its own indentation and to be followed by `const walletConnectPeerInfo = createLazyPromise(` or `const postmessagePeerInfo = attempt.information(`', listed(next, 'neither declaration'))
  }
  if (!pairing[2]!.includes('await p2pTransport.connect()')) fail(file, '`await p2pTransport.connect()` inside the p2pPeerInfo initializer', 'an initializer without it (' + declarations[0] + ')')
  return code.replace(pairingInfo, '$1const p2pPeerInfo = createLazyPromise(() => $2)$3')
}

const normalise = (id: string) => id.split('?')[0]!.replaceAll('\\', '/')

/** The edited code for one of the two files, or undefined for any other module. */
export function transformBeaconModule(code: string, id: string): string | undefined {
  const file = normalise(id)
  if (file.endsWith(dappClientFile)) return lazyPairingInfo(code)
  if (file.endsWith(walletConnectClientFile)) return lazySignClient(code)
  return undefined
}

export function lazyBeaconTransports(): Plugin {
  let sawBeacon = false
  const edited = new Set<string>()
  return {
    name: 'lazy-beacon-transports',
    apply: 'build',
    buildStart() {
      sawBeacon = false
      edited.clear()
    },
    transform(code, id) {
      const file = normalise(id)
      if (file.includes('/node_modules/@ecadlabs/beacon-')) sawBeacon = true
      let result: string | undefined
      try {
        result = transformBeaconModule(code, id)
      } catch (error) {
        if (error instanceof LazyBeaconTransportError) this.error(error.message)
        throw error
      }
      if (result === undefined) return
      edited.add(file.endsWith(dappClientFile) ? dappClientFile : walletConnectClientFile)
      return { code: result, map: null }
    },
    buildEnd(error) {
      if (error || !sawBeacon) return
      const missing = [dappClientFile, walletConnectClientFile].filter(file => !edited.has(file))
      if (missing.length) {
        this.error('lazy-beacon-transports: the build bundled Beacon but never loaded ' + missing.map(file => file.slice('/node_modules/'.length)).join(' or ') +
          '. The package layout changed. Update scripts/lazy-beacon-transports.ts for this Beacon version.')
      }
    }
  }
}
