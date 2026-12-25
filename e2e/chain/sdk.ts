import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as coreNs from '@taquito/core'
import * as httpUtilsNs from '@taquito/http-utils'
import * as localForgingNs from '@taquito/local-forging'
import * as michelCodecNs from '@taquito/michel-codec'
import * as michelsonEncoderNs from '@taquito/michelson-encoder'
import * as rpcNs from '@taquito/rpc'
import * as signerNs from '@taquito/signer'
import * as taquitoNs from '@taquito/taquito'
import * as utilsNs from '@taquito/utils'

// The Taquito packages the lane lockfile installed. `@taquito/taquito` depends on all of them,
// so every lane has them at the top of node_modules.

// Node loads these packages as CommonJS. Names its export scanner misses are on `default`.
function unwrap<T extends object>(namespace: T): T {
  const fallback = (namespace as { default?: object }).default
  return { ...(fallback && typeof fallback === 'object' ? fallback : {}), ...namespace } as T
}

export const sdk = {
  core: unwrap(coreNs),
  httpUtils: unwrap(httpUtilsNs),
  localForging: unwrap(localForgingNs),
  michelCodec: unwrap(michelCodecNs),
  michelsonEncoder: unwrap(michelsonEncoderNs),
  rpc: unwrap(rpcNs),
  signer: unwrap(signerNs),
  taquito: unwrap(taquitoNs),
  utils: unwrap(utilsNs)
}
export type Sdk = typeof sdk

export const sdkPackageNames = [
  'core', 'http-utils', 'local-forging', 'michel-codec', 'michelson-encoder', 'rpc', 'signer', 'taquito', 'utils'
] as const

// Reads an export that only some lanes have. Returns undefined where it is missing.
export function optionalExport<T = unknown>(module: object, name: string): T | undefined {
  return (module as Record<string, unknown>)[name] as T | undefined
}

export type InstalledPackage = { version: string; directory: string; commitHash?: string }

export function installedSdk(expectedVersion: string, workspace = process.cwd()) {
  const require = createRequire(import.meta.url)
  const installed: Record<string, InstalledPackage> = {}
  for (const name of sdkPackageNames) {
    const manifestPath = require.resolve('@taquito/' + name + '/package.json')
    const directory = manifestPath.slice(0, -'/package.json'.length)
    const expectedDirectory = workspace + '/node_modules/@taquito/' + name
    if (directory !== expectedDirectory) {
      throw new Error('@taquito/' + name + ' resolved to ' + directory + ' instead of ' + expectedDirectory)
    }
    const { version } = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: string }
    if (version !== expectedVersion) {
      throw new Error('@taquito/' + name + ' is ' + version + ', but the lane pins ' + expectedVersion)
    }
    installed['@taquito/' + name] = { version, directory }
  }
  const stamps: [string, object][] = [
    ['@taquito/taquito', sdk.taquito], ['@taquito/rpc', sdk.rpc], ['@taquito/signer', sdk.signer],
    ['@taquito/utils', sdk.utils], ['@taquito/michel-codec', sdk.michelCodec], ['@taquito/local-forging', sdk.localForging]
  ]
  for (const [name, module] of stamps) {
    const stamp = optionalExport<{ commitHash?: string }>(module, 'VERSION')
    if (stamp?.commitHash) installed[name]!.commitHash = stamp.commitHash
  }
  return installed
}
