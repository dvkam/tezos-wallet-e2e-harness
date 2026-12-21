import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const safeVersionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const safePackagePattern = /^[a-z0-9-]+$/
const sha1CommitPattern = /^[a-f0-9]{40}$/
const sriSha512Pattern = /^sha512-[A-Za-z0-9+/]+={0,2}$/

export type RemoteSdkConfig = {
  taquito: {
    repo: string
    commit: string
    version: string
    registry: string
    packages: string[]
    tarballs: Record<string, string>
  }
  beacon: {
    repo: string
    branch: string
    commit: string
    version: string
    packages: string[]
    tarballs: Record<string, string>
  }
}

export function taquitoTarballName(pkg: string, version: string): string {
  return `taquito-${pkg}-${version}.tgz`
}

export function beaconTarballName(pkg: string, version: string): string {
  return `ecadlabs-${pkg}-${version}.tgz`
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function assertString(value: unknown, label: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`)
  if (pattern && !pattern.test(value)) throw new Error(`${label} does not match ${pattern}`)
  return value
}

function assertUrl(value: unknown, label: string): string {
  const text = assertString(value, label)
  let parsed: URL
  try { parsed = new URL(text) } catch { throw new Error(`${label} must be a valid URL`) }
  if (parsed.protocol !== 'https:') throw new Error(`${label} must use https`)
  return text
}

function parsePackageTarballs(
  rawPackages: unknown,
  rawTarballs: unknown,
  version: string,
  nameFn: (pkg: string, version: string) => string,
  label: string
): { packages: string[]; tarballs: Record<string, string> } {
  if (!Array.isArray(rawPackages) || rawPackages.length === 0) {
    throw new Error(`${label}.packages must be a non-empty array`)
  }
  const packages = rawPackages.map((item, i) => assertString(item, `${label}.packages[${i}]`, safePackagePattern))
  const uniquePackages = new Set(packages)
  if (uniquePackages.size !== packages.length) {
    throw new Error(`${label}.packages contains duplicate entries`)
  }
  const tarballObj = assertRecord(rawTarballs, `${label}.tarballs`)
  const expectedNames = new Set(packages.map(pkg => nameFn(pkg, version)))
  const actualKeys = Object.keys(tarballObj)
  if (actualKeys.length !== expectedNames.size) {
    throw new Error(`${label}.tarballs key count (${actualKeys.length}) does not match expected package count (${expectedNames.size})`)
  }
  const tarballs: Record<string, string> = {}
  for (const key of actualKeys) {
    if (!expectedNames.has(key)) throw new Error(`Unexpected tarball key in ${label}.tarballs: ${key}`)
    tarballs[key] = assertString(tarballObj[key], `${label}.tarballs.${key}`, sriSha512Pattern)
  }
  for (const expected of expectedNames) {
    if (!Object.hasOwn(tarballs, expected)) throw new Error(`Missing tarball key in ${label}.tarballs: ${expected}`)
  }
  return { packages, tarballs }
}

export function parseRemoteSdkConfig(raw: unknown): RemoteSdkConfig {
  const obj = assertRecord(raw, 'remote-sdk.json')
  const taquito = assertRecord(obj.taquito, 'taquito')
  const beacon = assertRecord(obj.beacon, 'beacon')
  const taquitoVersion = assertString(taquito.version, 'taquito.version', safeVersionPattern)
  const beaconVersion = assertString(beacon.version, 'beacon.version', safeVersionPattern)
  const taquitoSet = parsePackageTarballs(taquito.packages, taquito.tarballs, taquitoVersion, taquitoTarballName, 'taquito')
  const beaconSet = parsePackageTarballs(beacon.packages, beacon.tarballs, beaconVersion, beaconTarballName, 'beacon')
  return {
    taquito: {
      repo: assertUrl(taquito.repo, 'taquito.repo'),
      commit: assertString(taquito.commit, 'taquito.commit', sha1CommitPattern),
      version: taquitoVersion,
      registry: assertUrl(taquito.registry, 'taquito.registry'),
      ...taquitoSet
    },
    beacon: {
      repo: assertUrl(beacon.repo, 'beacon.repo'),
      branch: assertString(beacon.branch, 'beacon.branch'),
      commit: assertString(beacon.commit, 'beacon.commit', sha1CommitPattern),
      version: beaconVersion,
      ...beaconSet
    }
  }
}

export function loadRemoteSdkConfig(): RemoteSdkConfig {
  return parseRemoteSdkConfig(JSON.parse(readFileSync(path.join(root, 'fixtures/remote-sdk.json'), 'utf8')))
}

export function remoteSdkDir(config = loadRemoteSdkConfig()): string {
  const artifactRoot = path.resolve(process.env.WALLET_ARTIFACT_ROOT ?? path.join(root, '.artifacts'))
  return path.join(artifactRoot, 'remote-sdk', `taquito-${config.taquito.commit.slice(0, 12)}-beacon-${config.beacon.commit.slice(0, 12)}`)
}

function sriSha512(filePath: string): string {
  const hash = createHash('sha512').update(readFileSync(filePath)).digest('base64')
  return `sha512-${hash}`
}

function repackDeterministic(sourceTgz: string, destinationTgz: string, commitEpoch: number) {
  const py = `
import gzip, io, sys, tarfile
src_path, dst_path, epoch = sys.argv[1], sys.argv[2], int(sys.argv[3])
entries = []
with tarfile.open(src_path, 'r:gz') as src:
    for member in src.getmembers():
        data = src.extractfile(member).read() if member.isfile() else None
        entries.append((member, data))
entries.sort(key=lambda item: item[0].name)
buf = io.BytesIO()
with gzip.GzipFile(filename='', mode='wb', fileobj=buf, mtime=0, compresslevel=9) as gz:
    with tarfile.open(fileobj=gz, mode='w', format=tarfile.USTAR_FORMAT) as dst:
        for member, data in entries:
            info = tarfile.TarInfo(name=member.name)
            info.type = member.type
            info.mode = member.mode
            info.uid = 0
            info.gid = 0
            info.uname = ''
            info.gname = ''
            info.mtime = epoch
            if member.isfile():
                info.size = len(data)
                dst.addfile(info, io.BytesIO(data))
            else:
                info.size = 0
                info.linkname = member.linkname
                dst.addfile(info)
with open(dst_path, 'wb') as out:
    out.write(buf.getvalue())
`
  execFileSync('python3', ['-c', py, sourceTgz, destinationTgz, String(commitEpoch)], { stdio: 'inherit' })
}

export function verifyRemoteSdk(config = loadRemoteSdkConfig(), { allowUnpinned = false } = {}) {
  const dir = remoteSdkDir(config)
  const verifiedTaquito: Record<string, { file: string; integrity: string }> = {}
  for (const pkg of config.taquito.packages) {
    const filename = taquitoTarballName(pkg, config.taquito.version)
    const expected = config.taquito.tarballs[filename]
    if (!allowUnpinned && !expected) throw new Error('Missing pinned integrity for ' + filename)
    const fullPath = path.join(dir, filename)
    if (!existsSync(fullPath)) {
      throw new Error(`Missing remote Taquito tarball ${fullPath}. Run npm run sdk:acquire first.`)
    }
    const actual = sriSha512(fullPath)
    if (!allowUnpinned && actual !== expected) {
      throw new Error(`Remote Taquito tarball integrity mismatch for ${filename}: expected ${expected}, got ${actual}`)
    }
    verifiedTaquito['@taquito/' + pkg] = { file: filename, integrity: actual }
  }
  const verifiedBeacon: Record<string, { file: string; integrity: string }> = {}
  for (const pkg of config.beacon.packages) {
    const filename = beaconTarballName(pkg, config.beacon.version)
    const expected = config.beacon.tarballs[filename]
    if (!allowUnpinned && !expected) throw new Error('Missing pinned integrity for ' + filename)
    const fullPath = path.join(dir, filename)
    if (!existsSync(fullPath)) {
      throw new Error(`Missing remote Beacon tarball ${fullPath}. Run npm run sdk:acquire first.`)
    }
    const actual = sriSha512(fullPath)
    if (!allowUnpinned && actual !== expected) {
      throw new Error(`Remote Beacon tarball integrity mismatch for ${filename}: expected ${expected}, got ${actual}`)
    }
    verifiedBeacon['@ecadlabs/' + pkg] = { file: filename, integrity: actual }
  }
  return {
    dir,
    taquito: { commit: config.taquito.commit, version: config.taquito.version, packages: verifiedTaquito },
    beacon: { commit: config.beacon.commit, version: config.beacon.version, packages: verifiedBeacon }
  }
}

type LockEntry = {
  name?: string
  version?: string
  resolved?: string
  integrity?: string
  optional?: boolean
}

type InstalledEntry = {
  path: string
  name: string
  version: string
}

function parseLockPackages(value: unknown): Record<string, LockEntry> {
  const obj = assertRecord(value, 'package-lock.json')
  const rawPackages = assertRecord(obj.packages, 'package-lock.json.packages')
  const packages: Record<string, LockEntry> = {}
  for (const [location, rawEntry] of Object.entries(rawPackages)) {
    const entry = assertRecord(rawEntry, `packages[${location}]`)
    const parsed: LockEntry = {}
    if (entry.name !== undefined) {
      if (typeof entry.name !== 'string') throw new Error(`packages[${location}].name must be a string`)
      parsed.name = entry.name
    }
    if (entry.version !== undefined) {
      if (typeof entry.version !== 'string') throw new Error(`packages[${location}].version must be a string`)
      parsed.version = entry.version
    }
    if (entry.resolved !== undefined) {
      if (typeof entry.resolved !== 'string') throw new Error(`packages[${location}].resolved must be a string`)
      parsed.resolved = entry.resolved
    }
    if (entry.integrity !== undefined) {
      if (typeof entry.integrity !== 'string') throw new Error(`packages[${location}].integrity must be a string`)
      parsed.integrity = entry.integrity
    }
    if (entry.optional !== undefined) {
      if (typeof entry.optional !== 'boolean') throw new Error(`packages[${location}].optional must be a boolean`)
      parsed.optional = entry.optional
    }
    packages[location] = parsed
  }
  return packages
}

function parseInstalled(inventory: unknown): InstalledEntry[] {
  if (!Array.isArray(inventory)) throw new Error('inventory must be an array')
  return inventory.map((item, i) => {
    const entry = assertRecord(item, `inventory[${i}]`)
    return {
      path: assertString(entry.path, `inventory[${i}].path`),
      name: assertString(entry.name, `inventory[${i}].name`),
      version: assertString(entry.version, `inventory[${i}].version`)
    }
  })
}

function isRegistryTarballUrl(resolved: string): boolean {
  let url: URL
  try { url = new URL(resolved) } catch { return false }
  return url.protocol === 'https:' && url.hostname === 'registry.npmjs.org' && url.port === '' &&
    url.username === '' && url.password === '' && url.search === '' && url.hash === '' &&
    url.pathname.endsWith('.tgz')
}

export function validateRemoteGraph(value: unknown, inventory: unknown, config = loadRemoteSdkConfig()) {
  const lockPackages = parseLockPackages(value)
  const installed = parseInstalled(inventory)
  const paths = new Set<string>()
  const result = installed.map(pkg => {
    if (paths.has(pkg.path)) throw new Error('Duplicate installed path: ' + pkg.path)
    paths.add(pkg.path)
    const expected = lockPackages[pkg.path]
    if (!expected || !pkg.path.startsWith('node_modules/')) throw new Error('Installed package not in the lock: ' + pkg.path)
    const expectedName = expected.name ?? pkg.path.slice(pkg.path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    if (pkg.name !== expectedName) throw new Error('Installed package name differs from lock at ' + pkg.path)
    if (pkg.version !== expected.version) throw new Error('Installed version differs from lock at ' + pkg.path)
    if (!expected.integrity || !expected.integrity.startsWith('sha512-')) {
      throw new Error('Weak or missing integrity digest at ' + pkg.path)
    }
    if (!expected.resolved) throw new Error('Missing resolved provenance at ' + pkg.path)
    if (pkg.name.startsWith('@taquito/')) {
      const shortName = pkg.name.slice('@taquito/'.length)
      const filename = taquitoTarballName(shortName, config.taquito.version)
      const expectedResolved = `file:.remote-sdk/${filename}`
      const expectedIntegrity = config.taquito.tarballs[filename]
      if (!expectedIntegrity) throw new Error('Unpinned remote Taquito package: ' + pkg.name)
      if (pkg.version !== config.taquito.version) throw new Error('Remote Taquito version mismatch at ' + pkg.path)
      if (expected.resolved !== expectedResolved || expected.integrity !== expectedIntegrity) {
        throw new Error(`Unexpected remote Taquito provenance or integrity at ${pkg.path}`)
      }
    } else if (pkg.name.startsWith('@ecadlabs/beacon-')) {
      const shortName = pkg.name.slice('@ecadlabs/'.length)
      const filename = beaconTarballName(shortName, config.beacon.version)
      const expectedResolved = `file:.remote-sdk/${filename}`
      const expectedIntegrity = config.beacon.tarballs[filename]
      if (!expectedIntegrity) throw new Error('Unpinned remote Beacon package: ' + pkg.name)
      if (pkg.version !== config.beacon.version) throw new Error('Remote Beacon version mismatch at ' + pkg.path)
      if (expected.resolved !== expectedResolved || expected.integrity !== expectedIntegrity) {
        throw new Error(`Unexpected remote Beacon provenance or integrity at ${pkg.path}`)
      }
    } else if (!isRegistryTarballUrl(expected.resolved)) {
      throw new Error('Invalid registry tarball URL at ' + pkg.path)
    }
    return { ...pkg, resolved: expected.resolved, integrity: expected.integrity }
  })
  for (const [location, pkg] of Object.entries(lockPackages)) {
    if (location && !paths.has(location) && !pkg.optional) throw new Error('Missing required installed package: ' + location)
  }
  return result
}

async function downloadFile(url: string, destination: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  writeFileSync(destination, bytes)
}

export async function acquireRemoteSdk(config = loadRemoteSdkConfig(), { allowUnpinned = false } = {}) {
  const dir = remoteSdkDir(config)
  if (!allowUnpinned) {
    try {
      return verifyRemoteSdk(config)
    } catch {
      // Download/rebuild missing or stale tarballs below.
    }
  }
  mkdirSync(dir, { recursive: true })

  // 1. Download and verify pinned Taquito tarballs using the full 40-char commit SHA.
  for (const pkg of config.taquito.packages) {
    const filename = taquitoTarballName(pkg, config.taquito.version)
    const destination = path.join(dir, filename)
    const expected = config.taquito.tarballs[filename]
    if (!allowUnpinned && existsSync(destination) && expected && sriSha512(destination) === expected) continue
    const url = `${config.taquito.registry}/@taquito/${pkg}@${config.taquito.commit}`
    await downloadFile(url, destination)
    const actual = sriSha512(destination)
    if (!allowUnpinned && expected && actual !== expected) {
      rmSync(destination, { force: true })
      throw new Error(`Downloaded Taquito tarball integrity mismatch for ${filename}: expected ${expected}, got ${actual}`)
    }
  }

  // 2. Build and deterministically repack Beacon tarballs only if any are missing or stale.
  const beaconReady = !allowUnpinned && config.beacon.packages.every(pkg => {
    const filename = beaconTarballName(pkg, config.beacon.version)
    const destination = path.join(dir, filename)
    const expected = config.beacon.tarballs[filename]
    return existsSync(destination) && Boolean(expected) && sriSha512(destination) === expected
  })
  if (!beaconReady) {
    const legacyDir = path.join(path.dirname(dir), 'beacon-' + config.beacon.commit)
    let copiedFromLegacy = true
    if (!allowUnpinned && existsSync(legacyDir)) {
      for (const pkg of config.beacon.packages) {
        const filename = beaconTarballName(pkg, config.beacon.version)
        const src = path.join(legacyDir, filename)
        const expected = config.beacon.tarballs[filename]
        if (existsSync(src) && expected && sriSha512(src) === expected) {
          writeFileSync(path.join(dir, filename), readFileSync(src))
        } else {
          copiedFromLegacy = false
          break
        }
      }
    } else {
      copiedFromLegacy = false
    }
    if (!copiedFromLegacy) {
      const scratch = mkdtempSync(path.join(tmpdir(), 'remote-beacon-sdk-'))
      try {
        const repoDir = path.join(scratch, 'beacon')
        execFileSync('git', ['clone', '--depth', '1', '--branch', config.beacon.branch, config.beacon.repo, repoDir], { stdio: 'inherit' })
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
        if (head !== config.beacon.commit) {
          execFileSync('git', ['fetch', '--depth', '1', 'origin', config.beacon.commit], { cwd: repoDir, encoding: 'utf8', stdio: 'inherit' })
          execFileSync('git', ['checkout', config.beacon.commit], { cwd: repoDir, stdio: 'inherit' })
        }
        const commitEpoch = Number(execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim())
        execFileSync('./scripts/npm11.sh', ['ci', '--ignore-scripts'], { cwd: repoDir, stdio: 'inherit' })
        execFileSync('npm', ['run', 'prebuild'], { cwd: repoDir, stdio: 'inherit' })
        execFileSync('npm', ['run', 'build:packages'], { cwd: repoDir, stdio: 'inherit' })

        const packDir = path.join(scratch, 'packed')
        mkdirSync(packDir, { recursive: true })
        for (const pkg of config.beacon.packages) {
          const pkgDir = path.join(repoDir, 'packages', pkg)
          const packedName = execFileSync('npm', ['pack', '--pack-destination', packDir], { cwd: pkgDir, encoding: 'utf8' })
            .trim()
            .split(/\r?\n/)
            .at(-1)!
          const filename = beaconTarballName(pkg, config.beacon.version)
          const destination = path.join(dir, filename)
          repackDeterministic(path.join(packDir, packedName), destination, commitEpoch)
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    }
  }
  return verifyRemoteSdk(config, { allowUnpinned })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const acquire = process.argv.includes('--acquire')
  const allowUnpinned = process.argv.includes('--allow-unpinned')
  const result = acquire ? await acquireRemoteSdk(undefined, { allowUnpinned }) : verifyRemoteSdk()
  console.log(JSON.stringify(result, null, 2))
}
