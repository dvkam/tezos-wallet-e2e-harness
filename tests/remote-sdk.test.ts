import test from 'node:test'
import assert from 'node:assert/strict'
import { beaconTarballName, loadRemoteSdkConfig, parseRemoteSdkConfig, taquitoTarballName, validateRemoteGraph } from '../scripts/remote-sdk.ts'
import { parseRunArgs } from '../scripts/consumer-workspace.ts'

const config = loadRemoteSdkConfig()
const taquitoTarball = taquitoTarballName('taquito', config.taquito.version)
const taquitoIntegrity = config.taquito.tarballs[taquitoTarball]!
const beaconDappTarball = beaconTarballName('beacon-dapp', config.beacon.version)
const beaconDappIntegrity = config.beacon.tarballs[beaconDappTarball]!

const validLock = {
  packages: {
    '': { name: 'tezos-wallet-e2e-harness', version: '0.1.0' },
    'node_modules/@taquito/taquito': {
      version: config.taquito.version,
      resolved: `file:.remote-sdk/${taquitoTarball}`,
      integrity: taquitoIntegrity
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

test('validateRemoteGraph accepts pinned local Taquito and Beacon tarballs and registry transitives', () => {
  const result = validateRemoteGraph(validLock, validInventory, config)
  assert.equal(result.length, 3)
})

test('validateRemoteGraph rejects Taquito packages from a remote registry or mismatched integrity', () => {
  const wrongRegistry = structuredClone(validLock)
  wrongRegistry.packages['node_modules/@taquito/taquito'].resolved = 'https://registry.npmjs.org/@taquito/taquito/-/taquito-25.2.0.tgz'
  assert.throws(() => validateRemoteGraph(wrongRegistry, validInventory, config), /Unexpected remote Taquito provenance or integrity/)

  const livePreview = structuredClone(validLock)
  livePreview.packages['node_modules/@taquito/taquito'].resolved = `${config.taquito.registry}/@taquito/taquito@${config.taquito.commit}`
  assert.throws(() => validateRemoteGraph(livePreview, validInventory, config), /Unexpected remote Taquito provenance or integrity/)

  const badIntegrity = structuredClone(validLock)
  badIntegrity.packages['node_modules/@taquito/taquito'].integrity = 'sha512-tampered=='
  assert.throws(() => validateRemoteGraph(badIntegrity, validInventory, config), /Unexpected remote Taquito provenance or integrity/)
})

test('validateRemoteGraph rejects Beacon packages with mismatched integrity or unpinned package names', () => {
  const mutated = structuredClone(validLock)
  mutated.packages['node_modules/@ecadlabs/beacon-dapp'].integrity = 'sha512-tampered=='
  assert.throws(() => validateRemoteGraph(mutated, validInventory, config), /Unexpected remote Beacon provenance or integrity/)

  const unpinnedLock = structuredClone(validLock)
  ;(unpinnedLock.packages as Record<string, unknown>)['node_modules/@ecadlabs/beacon-wallet'] = {
    version: config.beacon.version,
    resolved: `file:.remote-sdk/${beaconTarballName('beacon-wallet', config.beacon.version)}`,
    integrity: 'sha512-wallet=='
  }
  const unpinnedInventory = [
    ...validInventory,
    { path: 'node_modules/@ecadlabs/beacon-wallet', name: '@ecadlabs/beacon-wallet', version: config.beacon.version }
  ]
  assert.throws(() => validateRemoteGraph(unpinnedLock, unpinnedInventory, config), /Unpinned remote Beacon package/)
})

test('validateRemoteGraph rejects non-registry transitives, weak integrity, duplicate paths, and missing required packages', () => {
  const evilTransitive = structuredClone(validLock)
  evilTransitive.packages['node_modules/buffer'].resolved = 'https://evil.example/buffer-6.0.3.tgz'
  assert.throws(() => validateRemoteGraph(evilTransitive, validInventory, config), /Invalid registry tarball URL/)

  const weakIntegrity = structuredClone(validLock)
  weakIntegrity.packages['node_modules/buffer'].integrity = 'sha1-weak=='
  assert.throws(() => validateRemoteGraph(weakIntegrity, validInventory, config), /Weak or missing integrity digest/)

  const duplicateInventory = [...validInventory, validInventory[0]!]
  assert.throws(() => validateRemoteGraph(validLock, duplicateInventory, config), /Duplicate installed path/)

  const missingInventory = validInventory.slice(0, 2)
  assert.throws(() => validateRemoteGraph(validLock, missingInventory, config), /Missing required installed package/)
})

test('parseRemoteSdkConfig rejects unsafe versions, unsafe package names, and mismatched tarball key sets', () => {
  const badVersion = structuredClone(config)
  badVersion.taquito.version = '../25.2.0'
  assert.throws(() => parseRemoteSdkConfig(badVersion), /taquito\.version/)

  const badPackage = structuredClone(config)
  badPackage.beacon.packages = [...badPackage.beacon.packages, '../evil']
  assert.throws(() => parseRemoteSdkConfig(badPackage), /beacon\.packages/)

  const extraTarball = structuredClone(config)
  extraTarball.taquito.tarballs['taquito-extra-25.2.0.tgz'] = 'sha512-extra=='
  assert.throws(() => parseRemoteSdkConfig(extraTarball), /taquito\.tarballs key count/)

  const missingTarball = structuredClone(config)
  delete missingTarball.beacon.tarballs[beaconDappTarball]
  assert.throws(() => parseRemoteSdkConfig(missingTarball), /beacon\.tarballs key count/)
})

test('parseRunArgs accepts the remote lane', () => {
  assert.deepEqual(parseRunArgs(['check', '--lane', 'remote']), { mode: 'check', lane: 'remote' })
})
