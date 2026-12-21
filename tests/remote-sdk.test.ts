import test from 'node:test'
import assert from 'node:assert/strict'
import { beaconTarballName, loadRemoteSdkConfig, validateRemoteGraph } from '../scripts/remote-sdk.ts'
import { parseRunArgs } from '../scripts/consumer-workspace.ts'

const config = loadRemoteSdkConfig()
const beaconDappTarball = beaconTarballName('beacon-dapp', config.beacon.version)
const beaconDappIntegrity = config.beacon.tarballs[beaconDappTarball]!

const validLock = {
  packages: {
    '': { name: 'tezos-wallet-e2e-harness', version: '0.1.0' },
    'node_modules/@taquito/taquito': {
      version: config.taquito.version,
      resolved: `${config.taquito.registry}/@taquito/taquito@${config.taquito.shortCommit}`,
      integrity: 'sha512-taquito=='
    },
    'node_modules/@ecadlabs/beacon-dapp': {
      version: config.beacon.version,
      resolved: `file:.remote-sdk/${beaconDappTarball}`,
      integrity: beaconDappIntegrity
    },
    'node_modules/buffer': {
      version: '6.0.3',
      resolved: 'https://registry.npmjs.org/buffer/-/buffer-6.0.3.tgz',
      integrity: 'sha512-buffer=='
    }
  }
}

const validInventory = [
  { path: 'node_modules/@taquito/taquito', name: '@taquito/taquito', version: config.taquito.version },
  { path: 'node_modules/@ecadlabs/beacon-dapp', name: '@ecadlabs/beacon-dapp', version: config.beacon.version },
  { path: 'node_modules/buffer', name: 'buffer', version: '6.0.3' }
]

test('validateRemoteGraph accepts pinned pkg.pr.new Taquito, pinned local Beacon tarballs, and registry transitives', () => {
  const result = validateRemoteGraph(validLock, validInventory, config)
  assert.equal(result.length, 3)
})

test('validateRemoteGraph rejects Taquito packages from the wrong commit or registry', () => {
  const mutated = structuredClone(validLock)
  mutated.packages['node_modules/@taquito/taquito'].resolved = 'https://registry.npmjs.org/@taquito/taquito/-/taquito-25.2.0.tgz'
  assert.throws(() => validateRemoteGraph(mutated, validInventory, config), /Unexpected remote Taquito provenance/)
})

test('validateRemoteGraph rejects Beacon packages with mismatched integrity', () => {
  const mutated = structuredClone(validLock)
  mutated.packages['node_modules/@ecadlabs/beacon-dapp'].integrity = 'sha512-tampered=='
  assert.throws(() => validateRemoteGraph(mutated, validInventory, config), /Unexpected remote Beacon provenance or integrity/)
})

test('validateRemoteGraph rejects non-registry transitive packages', () => {
  const mutated = structuredClone(validLock)
  mutated.packages['node_modules/buffer'].resolved = 'https://evil.example/buffer-6.0.3.tgz'
  assert.throws(() => validateRemoteGraph(mutated, validInventory, config), /Invalid registry tarball URL/)
})

test('parseRunArgs accepts the remote lane', () => {
  assert.deepEqual(parseRunArgs(['check', '--lane', 'remote']), { mode: 'check', lane: 'remote' })
})
