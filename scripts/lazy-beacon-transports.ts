import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'

const communicationClient = '/node_modules/@ecadlabs/beacon-transport-walletconnect/dist/esm/communication-client/WalletConnectCommunicationClient.js'
const signClientImport = /^import Client from '@walletconnect\/sign-client';\r?\n/m
const initialization = /(async initSignClientWithTimeout\([^)]*\) \{[^{}]*?\btry \{)(\r?\n)( +)/
const dappClient = '/node_modules/@ecadlabs/beacon-dapp/dist/esm/dapp-client/DAppClient.js'
const pairingInfo = /^( +)const p2pPeerInfo = ((?:new Promise|attempt\.information)\([^\r\n]*\r?\n[\s\S]*?^\1\}\))(;\r?\n\1const (?:walletConnectPeerInfo = createLazyPromise|postmessagePeerInfo = attempt\.information)\()/m

// The remote lane tests unreleased SDK code. No plugin in vite.config.ts may rewrite that code.
export function usesSourceBuiltSdk(manifestFile = 'package.json'): boolean {
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { dependencies: Record<string, string> }
  return manifest.dependencies['@ecadlabs/beacon-dapp']?.startsWith('file:') ?? false
}

export function lazyBeaconTransports(): Plugin {
  return {
    name: 'lazy-beacon-transports',
    apply: 'build',
    transform(code, id) {
      if (id.endsWith(dappClient)) {
        const pairing = pairingInfo.exec(code)
        if (!pairing?.[2]?.includes('await p2pTransport.connect()')) {
          this.error('Unexpected Beacon Matrix pairing initialization; update the lazy pairing info for this SDK version.')
        }
        return { code: code.replace(pairingInfo, '$1const p2pPeerInfo = createLazyPromise(() => $2)$3'), map: null }
      }
      if (!id.endsWith(communicationClient)) return
      const withoutImport = code.replace(signClientImport, '')
      const start = initialization.exec(withoutImport)
      const use = /\bClient\.init\(/.exec(withoutImport)
      if (withoutImport === code || !start || !use || use.index < start.index ||
          withoutImport.match(/\bClient\b/g)?.length !== 1) {
        this.error('Unexpected Beacon WalletConnect SignClient initialization; update the lazy import for this SDK version.')
      }
      return {
        code: withoutImport.replace(initialization, "$1$2$3const { default: Client } = await import('@walletconnect/sign-client');$2$3"),
        map: null
      }
    }
  }
}
