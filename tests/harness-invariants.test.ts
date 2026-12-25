import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { isRemoteLane, laneVersions, type ConsumerLane } from '../scripts/consumer-workspace.ts'
import { beaconTarballName, loadRemoteSdkConfig, taquitoTarballName } from '../scripts/remote-sdk.ts'

const root = process.cwd()
const readJson = (relative: string) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'))
const sha256File = (relative: string) =>
  createHash('sha256').update(readFileSync(path.join(root, relative), 'utf8')).digest('hex')

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

test('root and consumer lane manifests pin exact versions and share scripts, devDependencies, engines, and overrides', () => {
  const rootPkg = readJson('package.json')
  const lanes = Object.keys(laneVersions)
  assert.ok(lanes.length >= 3, 'Expected stable, candidate, and historical lanes')

  const rootIsRemote = String(rootPkg.dependencies?.['@ecadlabs/beacon-dapp'] ?? '').startsWith('file:.remote-sdk/')
  const rootDepsToCheck = rootIsRemote ? rootPkg.devDependencies : { ...rootPkg.dependencies, ...rootPkg.devDependencies }
  for (const [dep, version] of Object.entries(rootDepsToCheck)) {
    assert.match(String(version), EXACT_SEMVER, `Root package.json must pin exact version for ${dep}, got ${version}`)
  }
  assert.equal(rootPkg.engines?.node, '>=24.22.1 <25', 'Root package.json must pin Node 24.22.1 engine range')
  const baseOverrides = Object.fromEntries(
    Object.entries(rootPkg.overrides ?? {}).filter(([key]) => !rootIsRemote || (!key.startsWith('@ecadlabs/beacon-') && !key.startsWith('@taquito/')))
  )

  for (const lane of lanes) {
    const expected = laneVersions[lane as ConsumerLane]
    const manifestPath = path.join('consumers', lane, 'package.json')
    const lockPath = path.join('consumers', lane, 'package-lock.json')
    assert.ok(existsSync(path.join(root, manifestPath)), `Missing ${manifestPath}`)
    assert.ok(existsSync(path.join(root, lockPath)), `Missing ${lockPath}`)

    const lanePkg = readJson(manifestPath)
    const laneLock = readJson(lockPath)

    if (isRemoteLane(lane as ConsumerLane)) {
      const remoteConfig = loadRemoteSdkConfig()
      for (const [dep, version] of Object.entries(lanePkg.devDependencies)) {
        assert.match(String(version), EXACT_SEMVER, `${manifestPath} must pin exact version for ${dep}, got ${version}`)
      }
      assert.equal(
        lanePkg.dependencies['@ecadlabs/beacon-dapp'],
        `file:.remote-sdk/${beaconTarballName('beacon-dapp', remoteConfig.beacon.version)}`,
        `${lane} beacon-dapp must match fixtures/remote-sdk.json`
      )
      assert.equal(
        lanePkg.dependencies['@ecadlabs/beacon-types'],
        `file:.remote-sdk/${beaconTarballName('beacon-types', remoteConfig.beacon.version)}`,
        `${lane} beacon-types must match fixtures/remote-sdk.json`
      )
      assert.equal(
        lanePkg.dependencies['@taquito/beacon-wallet'],
        `file:.remote-sdk/${taquitoTarballName('beacon-wallet', remoteConfig.taquito.version)}`,
        `${lane} beacon-wallet must match fixtures/remote-sdk.json`
      )
      assert.equal(
        lanePkg.dependencies['@taquito/taquito'],
        `file:.remote-sdk/${taquitoTarballName('taquito', remoteConfig.taquito.version)}`,
        `${lane} taquito must match fixtures/remote-sdk.json`
      )
      const isSdk = (name: string) => name.startsWith('@ecadlabs/beacon-') || name.startsWith('@taquito/')
      for (const [dep, version] of Object.entries(lanePkg.dependencies)) {
        if (!isSdk(dep)) assert.match(String(version), EXACT_SEMVER, `${manifestPath} must pin exact version for ${dep}, got ${version}`)
      }
      // Any other override would test the SDK with dependencies its packages do not ask for.
      assert.deepEqual(lanePkg.overrides, {
        ...baseOverrides,
        ...Object.fromEntries(remoteConfig.beacon.packages.map(pkg =>
          ['@ecadlabs/' + pkg, `file:.remote-sdk/${beaconTarballName(pkg, remoteConfig.beacon.version)}`])),
        ...Object.fromEntries(remoteConfig.taquito.packages.map(pkg =>
          ['@taquito/' + pkg, `file:.remote-sdk/${taquitoTarballName(pkg, remoteConfig.taquito.version)}`]))
      }, `${manifestPath} overrides drifted from fixtures/remote-sdk.json and root package.json`)
      // npm keeps the old integrity when a tarball changes under the same filename.
      const pinned: Record<string, string> = { ...remoteConfig.taquito.tarballs, ...remoteConfig.beacon.tarballs }
      const local = Object.entries(laneLock.packages as Record<string, { resolved?: string; integrity?: string }>)
        .filter(([, entry]) => entry.resolved?.startsWith('file:'))
      assert.ok(local.length > 0, `${lockPath} must resolve the SDK from local tarballs`)
      for (const [location, entry] of local) {
        assert.equal(entry.integrity, pinned[path.posix.basename(entry.resolved!)], `${lockPath} has a stale integrity at ${location}`)
      }
    } else {
      for (const [dep, version] of Object.entries({ ...lanePkg.dependencies, ...lanePkg.devDependencies })) {
        assert.match(String(version), EXACT_SEMVER, `${manifestPath} must pin exact version for ${dep}, got ${version}`)
      }

      assert.equal(lanePkg.dependencies['@ecadlabs/beacon-dapp'], expected.beacon, `${lane} beacon-dapp must match laneVersions`)
      assert.equal(lanePkg.dependencies['@ecadlabs/beacon-types'], expected.beacon, `${lane} beacon-types must match laneVersions`)
      assert.equal(lanePkg.dependencies['@taquito/beacon-wallet'], expected.taquito, `${lane} beacon-wallet must match laneVersions`)
      assert.equal(lanePkg.dependencies['@taquito/taquito'], expected.taquito, `${lane} taquito must match laneVersions`)

      const lockRootDeps = laneLock.packages?.['']?.dependencies ?? {}
      assert.equal(lockRootDeps['@ecadlabs/beacon-dapp'], expected.beacon, `${lockPath} root beacon-dapp must match laneVersions`)
      assert.equal(lockRootDeps['@taquito/taquito'], expected.taquito, `${lockPath} root taquito must match laneVersions`)
      assert.deepEqual(lanePkg.overrides, baseOverrides, `${manifestPath} overrides drifted from root package.json`)
    }

    assert.deepEqual(lanePkg.scripts, rootPkg.scripts, `${manifestPath} scripts drifted from root package.json`)
    assert.deepEqual(lanePkg.devDependencies, rootPkg.devDependencies, `${manifestPath} devDependencies drifted from root package.json`)
    assert.deepEqual(lanePkg.engines, rootPkg.engines, `${manifestPath} engines drifted from root package.json`)
  }
})

test('every Playwright config enforces zero retries, single worker, and is typechecked by tsconfig.json', () => {
  const tsconfig = readJson('tsconfig.json')
  const included = new Set<string>(tsconfig.include ?? [])
  const configs = readdirSync(root).filter(name => /^playwright(\..+)?\.config\.ts$/.test(name)).sort()
  assert.ok(configs.length >= 2, 'Expected Playwright config files in repository root')

  for (const file of configs) {
    const source = readFileSync(path.join(root, file), 'utf8')
    assert.match(source, /\bretries:\s*0\b/, `${file} must set retries: 0`)
    assert.match(source, /\bworkers:\s*1\b/, `${file} must set workers: 1`)
    assert.ok(included.has(file), `${file} must be included in tsconfig.json`)
  }
})

test('formal coverage records match the SHA-256 hashes of covered source files on disk', () => {
  const pubCoverage = readJson('formal/coverage.json')
  for (const [file, expectedHash] of Object.entries<string>(pubCoverage.sha256)) {
    assert.equal(sha256File(file), expectedHash, `formal/coverage.json hash drifted for ${file}`)
  }

  const adapterCoverage = readJson('formal/adapter-coverage.json')
  for (const [file, expectedHash] of Object.entries<string>(adapterCoverage.sourceSha256)) {
    assert.equal(sha256File(file), expectedHash, `formal/adapter-coverage.json hash drifted for ${file}`)
  }
})

test('CI workflow pins Node 24.22.1 and .gitignore excludes local artifacts, reports, and tarballs', () => {
  const workflowPath = '.github/workflows/harness-checks.yml'
  if (existsSync(path.join(root, workflowPath))) {
    const workflow = readFileSync(path.join(root, workflowPath), 'utf8')
    assert.match(workflow, /node-version:\s*24\.22\.1\b/, 'CI workflow must pin Node 24.22.1')
  }

  const gitignorePath = '.gitignore'
  if (existsSync(path.join(root, gitignorePath))) {
    const lines = new Set(readFileSync(path.join(root, gitignorePath), 'utf8').split(/\r?\n/).map(line => line.trim()))
    for (const required of ['.artifacts/', 'reports/', 'playwright-report/', 'test-results/', 'node_modules/', 'dist/', '*.tgz']) {
      assert.ok(lines.has(required), `.gitignore must exclude ${required}`)
    }
  }
})
