import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertSourcePackages, assertStamped, beaconTarballName, buildEnv, checkoutCommit, loadRemoteSdkConfig, parseRemoteSdkConfig, repackDeterministic, taquitoTarballName, validateRemoteGraph, verifyRemoteSdk } from '../scripts/remote-sdk.ts'
import { parseRunArgs } from '../scripts/consumer-workspace.ts'
import { usesSourceBuiltSdk } from '../scripts/lazy-beacon-transports.ts'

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
  livePreview.packages['node_modules/@taquito/taquito'].resolved = `https://pkg.pr.new/ecadlabs/taquito/@taquito/taquito@${config.taquito.commit}`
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
  ;(unpinnedLock.packages as Record<string, unknown>)['node_modules/@ecadlabs/beacon-unpinned'] = {
    version: config.beacon.version,
    resolved: `file:.remote-sdk/${beaconTarballName('beacon-unpinned', config.beacon.version)}`,
    integrity: 'sha512-wallet=='
  }
  const unpinnedInventory = [
    ...validInventory,
    { path: 'node_modules/@ecadlabs/beacon-unpinned', name: '@ecadlabs/beacon-unpinned', version: config.beacon.version }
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

test('validateRemoteGraph takes listed registry-only Taquito packages from npm and nowhere else', () => {
  const location = 'node_modules/@taquito/sapling-wasm'
  const inventory = [...validInventory, { path: location, name: '@taquito/sapling-wasm', version: '0.3.0' }]
  const withWasm = (resolved: string) => ({ packages: { ...validLock.packages, [location]: { version: '0.3.0', resolved, integrity: 'sha512-wasm==' } } })
  const published = withWasm('https://registry.npmjs.org/@taquito/sapling-wasm/-/sapling-wasm-0.3.0.tgz')
  assert.equal(validateRemoteGraph(published, inventory, config).length, 4)
  assert.throws(() => validateRemoteGraph(withWasm('file:.remote-sdk/taquito-sapling-wasm-0.3.0.tgz'), inventory, config), /Invalid registry tarball URL/)
  const unlisted = structuredClone(config)
  unlisted.taquito.registryPackages = []
  assert.throws(() => validateRemoteGraph(published, inventory, unlisted), /Unpinned remote Taquito package/)
})

test('parseRemoteSdkConfig rejects a source-built package listed as registry-only, and unsafe refs', () => {
  const overlap = structuredClone(config)
  overlap.taquito.registryPackages = ['taquito']
  assert.throws(() => parseRemoteSdkConfig(overlap), /repeats a source-built package/)
  const badRef = structuredClone(config)
  badRef.beacon.ref = '--upload-pack=evil'
  assert.throws(() => parseRemoteSdkConfig(badRef), /beacon\.ref/)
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

test('verifyRemoteSdk allows unpinned hashes only when allowUnpinned is true', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'remote-sdk-test-'))
  const prevRoot = process.env.WALLET_ARTIFACT_ROOT
  try {
    process.env.WALLET_ARTIFACT_ROOT = scratch
    const dir = path.join(scratch, 'remote-sdk', `taquito-${config.taquito.commit.slice(0, 12)}-beacon-${config.beacon.commit.slice(0, 12)}`)
    mkdirSync(dir, { recursive: true })
    for (const pkg of config.taquito.packages) {
      writeFileSync(path.join(dir, taquitoTarballName(pkg, config.taquito.version)), 'replacement-taquito-' + pkg)
    }
    for (const pkg of config.beacon.packages) {
      writeFileSync(path.join(dir, beaconTarballName(pkg, config.beacon.version)), 'replacement-beacon-' + pkg)
    }
    assert.throws(() => verifyRemoteSdk(config), /Remote Taquito tarball integrity mismatch/)
    // With matching Taquito hashes, the Beacon hashes must still be checked.
    const taquitoMatches = structuredClone(config)
    for (const pkg of config.taquito.packages) {
      taquitoMatches.taquito.tarballs[taquitoTarballName(pkg, config.taquito.version)] =
        'sha512-' + createHash('sha512').update('replacement-taquito-' + pkg).digest('base64')
    }
    assert.throws(() => verifyRemoteSdk(taquitoMatches), /Remote Beacon tarball integrity mismatch/)
    const unpinned = verifyRemoteSdk(config, { allowUnpinned: true })
    assert.match(unpinned.taquito.packages['@taquito/taquito']!.integrity, /^sha512-/)
    assert.match(unpinned.beacon.packages['@ecadlabs/beacon-dapp']!.integrity, /^sha512-/)
  } finally {
    if (prevRoot === undefined) delete process.env.WALLET_ARTIFACT_ROOT
    else process.env.WALLET_ARTIFACT_ROOT = prevRoot
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('validateRemoteGraph compares every installed package with its lock entry', () => {
  const changed = (patch: Partial<(typeof validInventory)[number]>) => [{ ...validInventory[0]!, ...patch }, ...validInventory.slice(1)]
  assert.throws(() => validateRemoteGraph(validLock, changed({ version: '25.1.1' }), config), /Installed version differs from lock/)
  assert.throws(() => validateRemoteGraph(validLock, changed({ name: '@taquito/rpc' }), config), /Installed package name differs from lock/)
  const extra = [...validInventory, { path: 'node_modules/extra', name: 'extra', version: '1.0.0' }]
  assert.throws(() => validateRemoteGraph(validLock, extra, config), /Installed package not in the lock/)
  const unresolved = structuredClone(validLock)
  delete (unresolved.packages['node_modules/buffer'] as { resolved?: string }).resolved
  assert.throws(() => validateRemoteGraph(unresolved, validInventory, config), /Missing resolved provenance/)
})

test('validateRemoteGraph rejects a published Beacon package and another package installed under an SDK name', () => {
  const published = structuredClone(validLock)
  published.packages['node_modules/@ecadlabs/beacon-dapp'].resolved = 'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.9.0-ecad.tgz'
  assert.throws(() => validateRemoteGraph(published, validInventory, config), /Unexpected remote Beacon provenance or integrity/)

  for (const location of ['node_modules/@taquito/rpc', 'node_modules/@ecadlabs/beacon-core']) {
    const aliased = { packages: { ...validLock.packages, [location]: { ...validLock.packages['node_modules/buffer'], name: 'buffer' } } }
    const inventory = [...validInventory, { path: location, name: 'buffer', version: '6.0.3' }]
    assert.throws(() => validateRemoteGraph(aliased, inventory, config), /in place of an SDK package/)
  }

  const location = 'node_modules/@taquito/sapling-wasm'
  for (const file of ['buffer/-/buffer-6.0.3.tgz', '@taquito/sapling-wasm/-/../../../buffer/-/buffer-6.0.3.tgz', '@taquito/sapling-wasm/-/sapling-wasm-0.2.0.tgz']) {
    const elsewhere = { packages: { ...validLock.packages, [location]: { version: '0.3.0', resolved: 'https://registry.npmjs.org/' + file, integrity: 'sha512-wasm==' } } }
    assert.throws(() => validateRemoteGraph(elsewhere, [...validInventory, { path: location, name: '@taquito/sapling-wasm', version: '0.3.0' }], config), /Unexpected registry source/)
  }
})

test('assertSourcePackages requires the pins to list exactly the public packages in the source tree', () => {
  const names = ['@taquito/core', '@taquito/rpc']
  assertSourcePackages(names, '@taquito/', ['core', 'rpc'], ['sapling-wasm'])
  assert.throws(() => assertSourcePackages(names, '@taquito/', ['rpc']), /"unpinned":\["@taquito\/core"\]/)
  assert.throws(() => assertSourcePackages(names, '@taquito/', ['core', 'rpc', 'signer']), /"absent":\["@taquito\/signer"\]/)
  assert.throws(() => assertSourcePackages(names, '@taquito/', ['rpc'], ['core']), /"shadowed":\["core"\]/)
})

test('a version bump loads while pins are refreshed, and only then', () => {
  const bumped = structuredClone(config)
  bumped.taquito.version = config.taquito.version + '-next'
  assert.throws(() => parseRemoteSdkConfig(bumped), /Unexpected tarball key in taquito\.tarballs/)
  assert.equal(parseRemoteSdkConfig(bumped, { allowUnpinned: true }).taquito.version, bumped.taquito.version)
})

test('the caller cannot change the checkout through git variables, config, templates or hooks', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'remote-sdk-checkout-test-'))
  const saved = { ...process.env }
  try {
    const repo = path.join(scratch, 'repo')
    mkdirSync(repo)
    writeFileSync(path.join(repo, 'file.txt'), 'pinned\n')
    // With the caller's git variables, a run inside a hook or rebase would commit to the caller's repository.
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: repo, env: buildEnv(), encoding: 'utf8' }).trim()
    git('init', '--quiet')
    git('add', 'file.txt')
    git('commit', '--quiet', '-m', 'pinned')
    const commit = git('rev-parse', 'HEAD')
    const hooks = path.join(scratch, 'template/hooks')
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\necho changed > file.txt\n')
    chmodSync(path.join(hooks, 'post-checkout'), 0o755)
    const gitconfig = path.join(scratch, 'gitconfig')
    writeFileSync(gitconfig, '[core]\n\thooksPath = ' + hooks + '\n')
    const configHome = path.join(scratch, 'config-home')
    const attributesHome = path.join(scratch, 'attributes-home')
    mkdirSync(configHome)
    writeFileSync(path.join(configHome, '.gitconfig'), readFileSync(gitconfig))
    mkdirSync(path.join(attributesHome, 'git'), { recursive: true })
    writeFileSync(path.join(attributesHome, 'git/attributes'), 'file.txt text eol=crlf\n')
    for (const [index, hostile] of [
      { GIT_TEMPLATE_DIR: path.dirname(hooks) },
      { GIT_CONFIG_GLOBAL: gitconfig },
      { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks },
      { GIT_DIR: path.join(scratch, 'elsewhere') },
      { HOME: configHome },
      { XDG_CONFIG_HOME: attributesHome }
    ].entries()) {
      const checkout = path.join(scratch, 'checkout-' + index)
      Object.assign(process.env, hostile)
      try { checkoutCommit(repo, commit, checkout) }
      finally {
        for (const name of Object.keys(hostile)) {
          if (saved[name] === undefined) delete process.env[name]
          else process.env[name] = saved[name]
        }
      }
      assert.equal(readFileSync(path.join(checkout, 'file.txt'), 'utf8'), 'pinned\n', Object.keys(hostile)[0])
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('a build whose version file lacks the pinned commit is rejected', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'remote-sdk-stamp-test-'))
  try {
    const directories = ['stamped', 'unstamped'].map(name => path.join(scratch, name))
    for (const directory of directories) mkdirSync(path.join(directory, 'src'), { recursive: true })
    writeFileSync(path.join(directories[0]!, 'src/version.ts'), `commitHash: '${config.taquito.commit}'`)
    writeFileSync(path.join(directories[1]!, 'src/version.ts'), "commitHash: ''")
    assertStamped(directories.slice(0, 1), config.taquito.commit)
    assert.throws(() => assertStamped(directories, config.taquito.commit), /not stamped with the pinned commit: unstamped/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('repacking gives the same bytes whatever the umask and build time were', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'remote-sdk-repack-test-'))
  try {
    const repack = (name: string, fileMode: number, scriptMode: number, time: string) => {
      const directory = path.join(scratch, name, 'package')
      mkdirSync(directory, { recursive: true })
      for (const [file, mode] of [['index.js', fileMode], ['cli.js', scriptMode]] as const) {
        writeFileSync(path.join(directory, file), file)
        chmodSync(path.join(directory, file), mode)
      }
      const packed = path.join(scratch, name + '.tgz')
      execFileSync('tar', ['czf', packed, '--mtime=' + time, '-C', path.dirname(directory), 'package'])
      repackDeterministic(packed, packed + '.repacked', 1_700_000_000)
      return packed + '.repacked'
    }
    const first = repack('first', 0o644, 0o755, '2026-01-01')
    assert.deepEqual(readFileSync(first), readFileSync(repack('second', 0o664, 0o775, '2026-02-02')))
    const listing = execFileSync('tar', ['tzvf', first], { encoding: 'utf8' })
    assert.match(listing, /^-rwxr-xr-x .*package\/cli\.js$/m)
    assert.match(listing, /^-rw-r--r-- .*package\/index\.js$/m)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('only a lane with local SDK tarballs bundles the SDK unchanged', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'remote-sdk-manifest-test-'))
  try {
    const manifest = (version: string) => {
      const file = path.join(scratch, 'package.json')
      writeFileSync(file, JSON.stringify({ dependencies: { '@ecadlabs/beacon-dapp': version } }))
      return file
    }
    assert.equal(usesSourceBuiltSdk(manifest(`file:.remote-sdk/${beaconDappTarball}`)), true)
    assert.equal(usesSourceBuiltSdk(manifest('4.9.0-ecad')), false)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('parseRunArgs accepts the remote lane', () => {
  assert.deepEqual(parseRunArgs(['check', '--lane', 'remote']), { mode: 'check', lane: 'remote' })
})
