import { execFileSync, type StdioOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const safeVersionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const safePackagePattern = /^[a-z0-9-]+$/
const sha1CommitPattern = /^[a-f0-9]{40}$/
const sriSha512Pattern = /^sha512-[A-Za-z0-9+/]+={0,2}$/
const safeRefPattern = /^refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/

export type RemoteSdkConfig = {
  taquito: {
    repo: string
    ref: string
    commit: string
    version: string
    packages: string[]
    registryPackages: string[]
    tarballs: Record<string, string>
  }
  beacon: {
    repo: string
    ref: string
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
  label: string,
  allowUnpinned: boolean
): { packages: string[]; tarballs: Record<string, string> } {
  if (!Array.isArray(rawPackages) || rawPackages.length === 0) {
    throw new Error(`${label}.packages must be a non-empty array`)
  }
  const packages = rawPackages.map((item, i) => assertString(item, `${label}.packages[${i}]`, safePackagePattern))
  const uniquePackages = new Set(packages)
  if (uniquePackages.size !== packages.length) {
    throw new Error(`${label}.packages contains duplicate entries`)
  }
  // While pins are being refreshed, the old tarball names no longer fit the new version or package list.
  if (allowUnpinned) return { packages, tarballs: {} }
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

export function parseRemoteSdkConfig(raw: unknown, { allowUnpinned = false } = {}): RemoteSdkConfig {
  const obj = assertRecord(raw, 'remote-sdk.json')
  const taquito = assertRecord(obj.taquito, 'taquito')
  const beacon = assertRecord(obj.beacon, 'beacon')
  const taquitoVersion = assertString(taquito.version, 'taquito.version', safeVersionPattern)
  const beaconVersion = assertString(beacon.version, 'beacon.version', safeVersionPattern)
  const taquitoSet = parsePackageTarballs(taquito.packages, taquito.tarballs, taquitoVersion, taquitoTarballName, 'taquito', allowUnpinned)
  const beaconSet = parsePackageTarballs(beacon.packages, beacon.tarballs, beaconVersion, beaconTarballName, 'beacon', allowUnpinned)
  // Published packages in the @taquito scope that the monorepo does not build, such as the Sapling WASM.
  if (!Array.isArray(taquito.registryPackages)) throw new Error('taquito.registryPackages must be an array')
  const registryPackages = taquito.registryPackages.map((item, i) =>
    assertString(item, `taquito.registryPackages[${i}]`, safePackagePattern))
  for (const name of registryPackages) {
    if (taquitoSet.packages.includes(name)) throw new Error('taquito.registryPackages repeats a source-built package: ' + name)
  }
  return {
    taquito: {
      repo: assertUrl(taquito.repo, 'taquito.repo'),
      ref: assertString(taquito.ref, 'taquito.ref', safeRefPattern),
      commit: assertString(taquito.commit, 'taquito.commit', sha1CommitPattern),
      version: taquitoVersion,
      registryPackages,
      ...taquitoSet
    },
    beacon: {
      repo: assertUrl(beacon.repo, 'beacon.repo'),
      ref: assertString(beacon.ref, 'beacon.ref', safeRefPattern),
      commit: assertString(beacon.commit, 'beacon.commit', sha1CommitPattern),
      version: beaconVersion,
      ...beaconSet
    }
  }
}

export function loadRemoteSdkConfig(options: { allowUnpinned?: boolean } = {}): RemoteSdkConfig {
  return parseRemoteSdkConfig(JSON.parse(readFileSync(path.join(root, 'fixtures/remote-sdk.json'), 'utf8')), options)
}

export function remoteSdkDir(config = loadRemoteSdkConfig()): string {
  const artifactRoot = path.resolve(process.env.WALLET_ARTIFACT_ROOT ?? path.join(root, '.artifacts'))
  return path.join(artifactRoot, 'remote-sdk', `taquito-${config.taquito.commit.slice(0, 12)}-beacon-${config.beacon.commit.slice(0, 12)}`)
}

function sriSha512(filePath: string): string {
  const hash = createHash('sha512').update(readFileSync(filePath)).digest('base64')
  return `sha512-${hash}`
}

export function repackDeterministic(sourceTgz: string, destinationTgz: string, commitEpoch: number) {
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
            info.mode = 0o755 if member.isdir() or member.mode & 0o111 else 0o644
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
    const importName = pkg.path.slice(pkg.path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    if (/^@(?:taquito\/|ecadlabs\/beacon-)/.test(importName) && pkg.name !== importName) {
      throw new Error('Another package is installed in place of an SDK package at ' + pkg.path)
    }
    if (pkg.version !== expected.version) throw new Error('Installed version differs from lock at ' + pkg.path)
    if (!expected.integrity || !expected.integrity.startsWith('sha512-')) {
      throw new Error('Weak or missing integrity digest at ' + pkg.path)
    }
    if (!expected.resolved) throw new Error('Missing resolved provenance at ' + pkg.path)
    if (pkg.name.startsWith('@taquito/') && !config.taquito.registryPackages.includes(pkg.name.slice('@taquito/'.length))) {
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
    } else if (pkg.name.startsWith('@taquito/') &&
      expected.resolved !== `https://registry.npmjs.org/${pkg.name}/-/${pkg.name.slice('@taquito/'.length)}-${pkg.version}.tgz`) {
      throw new Error('Unexpected registry source for ' + pkg.name + ' at ' + pkg.path)
    }
    return { ...pkg, resolved: expected.resolved, integrity: expected.integrity }
  })
  for (const [location, pkg] of Object.entries(lockPackages)) {
    if (location && !paths.has(location) && !pkg.optional) throw new Error('Missing required installed package: ' + location)
  }
  return result
}

// Build logs go to stderr, so stdout stays the JSON summary.
const buildOutput: StdioOptions = ['ignore', 2, 2]

// The caller's git variables, config, templates and hooks could change what gets checked out or stamped.
export function buildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
  return { ...Object.fromEntries(inherited), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra }
}

// Fetches one exact commit, so a moved branch cannot change what gets built.
export function checkoutCommit(repo: string, commit: string, directory: string): number {
  mkdirSync(directory, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.attributesFile=/dev/null', ...args],
    { cwd: directory, env: buildEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
  git('init', '--quiet')
  git('fetch', '--quiet', '--depth', '1', repo, commit)
  git('checkout', '--quiet', '--detach', 'FETCH_HEAD')
  const head = git('rev-parse', 'HEAD')
  if (head !== commit) throw new Error(`Checked out ${head} instead of the pinned commit ${commit}`)
  return Number(git('show', '-s', '--format=%ct', 'HEAD'))
}

// Every public package in the source tree must be pinned, so none can quietly come from npm instead.
export function assertSourcePackages(publicNames: readonly string[], scope: string, packages: readonly string[], registryPackages: readonly string[] = []) {
  const pinned = new Set(packages.map(pkg => scope + pkg))
  const present = new Set(publicNames)
  const unpinned = [...present].filter(name => !pinned.has(name))
  const absent = [...pinned].filter(name => !present.has(name))
  const shadowed = registryPackages.filter(pkg => present.has(scope + pkg))
  if (unpinned.length || absent.length || shadowed.length) {
    throw new Error(`Pinned ${scope} packages do not match the source tree: ` + JSON.stringify({ unpinned, absent, shadowed }))
  }
}

function publicPackageNames(source: string): string[] {
  return readdirSync(path.join(source, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(path.join(source, 'packages', entry.name, 'package.json')))
    .map(entry => JSON.parse(readFileSync(path.join(source, 'packages', entry.name, 'package.json'), 'utf8')) as { name: string; private?: boolean })
    .filter(manifest => !manifest.private)
    .map(manifest => manifest.name)
}

function packPackages(directories: string[], scratch: string, destination: (name: string, version: string) => string, commitEpoch: number) {
  const packDir = path.join(scratch, 'packed')
  mkdirSync(packDir, { recursive: true })
  for (const directory of directories) {
    const { name, version } = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')) as { name: string; version: string }
    const packed = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir], { cwd: directory, encoding: 'utf8' })
    const [entry] = JSON.parse(packed) as { filename: string }[]
    if (!entry) throw new Error('npm pack produced no tarball for ' + name)
    repackDeterministic(path.join(packDir, path.basename(entry.filename)), destination(name, version), commitEpoch)
  }
}

// The stamping script exits 0 even when it could not read the commit.
export function assertStamped(directories: readonly string[], commit: string) {
  for (const directory of directories) {
    if (!readFileSync(path.join(directory, 'src/version.ts'), 'utf8').includes(commit)) {
      throw new Error('Taquito was not stamped with the pinned commit: ' + path.basename(directory))
    }
  }
}

function buildTaquito(config: RemoteSdkConfig['taquito'], dir: string, scratch: string) {
  const source = path.join(scratch, 'taquito')
  const commitEpoch = checkoutCommit(config.repo, config.commit, source)
  assertSourcePackages(publicPackageNames(source), '@taquito/', config.packages, config.registryPackages)
  const env = buildEnv({ NX_DAEMON: 'false', NX_SKIP_NX_CACHE: 'true', NX_NO_CLOUD: 'true', GIT_COMMIT: config.commit })
  const npm = (...args: string[]) => execFileSync('npm', args, { cwd: source, env, stdio: buildOutput })
  npm('ci', '--ignore-scripts', '--no-audit', '--no-fund')
  npm('run', 'version-stamp')
  const directories = config.packages.map(pkg => path.join(source, 'packages', pkg === 'taquito' ? pkg : 'taquito-' + pkg))
  assertStamped(directories, config.commit)
  npm('run', 'build')
  packPackages(directories, scratch,
    (name, version) => expectedTarball(name, '@taquito/', config, version, dir, taquitoTarballName), commitEpoch)
}

function buildBeacon(config: RemoteSdkConfig['beacon'], dir: string, scratch: string) {
  const source = path.join(scratch, 'beacon')
  const commitEpoch = checkoutCommit(config.repo, config.commit, source)
  assertSourcePackages(publicPackageNames(source), '@ecadlabs/', config.packages)
  const env = buildEnv({ NPM11_DIR: path.join(scratch, 'npm11') })
  execFileSync('./scripts/npm11.sh', ['ci', '--ignore-scripts'], { cwd: source, env, stdio: buildOutput })
  execFileSync('npm', ['run', 'build:packages'], { cwd: source, env, stdio: buildOutput })
  packPackages(config.packages.map(pkg => path.join(source, 'packages', pkg)), scratch,
    (name, version) => expectedTarball(name, '@ecadlabs/', config, version, dir, beaconTarballName), commitEpoch)
}

function expectedTarball(name: string, scope: string, config: { version: string; packages: string[] }, version: string, dir: string,
  nameFn: (pkg: string, version: string) => string): string {
  const pkg = name.startsWith(scope) ? name.slice(scope.length) : ''
  if (!config.packages.includes(pkg)) throw new Error('Built an unexpected package: ' + name)
  if (version !== config.version) throw new Error(`Built ${name}@${version}, but the pin says ${config.version}`)
  return path.join(dir, nameFn(pkg, version))
}

export function acquireRemoteSdk(config = loadRemoteSdkConfig(), { allowUnpinned = false } = {}) {
  const dir = remoteSdkDir(config)
  mkdirSync(dir, { recursive: true })
  const ready = (sdk: { packages: string[]; version: string; tarballs: Record<string, string> }, nameFn: (pkg: string, version: string) => string) =>
    !allowUnpinned && sdk.packages.every(pkg => {
      const filename = nameFn(pkg, sdk.version)
      const file = path.join(dir, filename)
      return existsSync(file) && sriSha512(file) === sdk.tarballs[filename]
    })
  for (const [name, isReady, build] of [
    ['taquito', ready(config.taquito, taquitoTarballName), (scratch: string) => buildTaquito(config.taquito, dir, scratch)],
    ['beacon', ready(config.beacon, beaconTarballName), (scratch: string) => buildBeacon(config.beacon, dir, scratch)]
  ] as const) {
    if (isReady) continue
    const scratch = mkdtempSync(path.join(tmpdir(), `remote-${name}-sdk-`))
    try { build(scratch) }
    finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
  }
  return verifyRemoteSdk(config, { allowUnpinned })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const acquire = process.argv.includes('--acquire')
  const allowUnpinned = process.argv.includes('--allow-unpinned')
  const result = acquire ? acquireRemoteSdk(loadRemoteSdkConfig({ allowUnpinned }), { allowUnpinned }) : verifyRemoteSdk()
  const tarballs = (packages: Record<string, { file: string; integrity: string }>) =>
    Object.fromEntries(Object.values(packages).map(({ file, integrity }) => [file, integrity]))
  // While refreshing pins, print the two `tarballs` maps in the form fixtures/remote-sdk.json uses.
  console.log(JSON.stringify(acquire && allowUnpinned
    ? { taquito: { tarballs: tarballs(result.taquito.packages) }, beacon: { tarballs: tarballs(result.beacon.packages) } }
    : result, null, 2))
}
