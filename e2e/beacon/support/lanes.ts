// Installs the Beacon packages of one lane into a fresh directory and checks the result against
// the lane lockfile. Released lanes come from the npm registry. The remote lane comes from
// tarballs built from the pinned commit: remote-packages.json names the commit and the SHA-512
// of every tarball, including beacon-wallet, which the consumer remote lane does not install.
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { validateGraph } from '../../../scripts/consumer-graph.ts'
import { loadRemoteSdkConfig, remoteSdkDir, validateRemoteGraph, type RemoteSdkConfig } from '../../../scripts/remote-sdk.ts'

const beaconRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const sourceRoot = path.dirname(path.dirname(beaconRoot))

export const beaconLanes = { stable: '4.8.5-ecad', candidate: '4.9.0-ecad', remote: '4.9.0-ecad', historical: '4.8.4-ecad' } as const
export type BeaconLane = keyof typeof beaconLanes
export const isBeaconLane = (value: string): value is BeaconLane => Object.hasOwn(beaconLanes, value)
export const lanePackages = [
  'beacon-core', 'beacon-dapp', 'beacon-transport-matrix', 'beacon-transport-postmessage', 'beacon-transport-walletconnect',
  'beacon-types', 'beacon-ui', 'beacon-utils', 'beacon-wallet'
] as const

export type RemotePin = { repo: string; branch: string; commit: string; baseTag: string; version: string; packages: string[]; tarballs: Record<string, string> }
const tarballName = (name: string, version: string) => 'ecadlabs-' + name + '-' + version + '.tgz'
const sri = (bytes: Uint8Array) => 'sha512-' + createHash('sha512').update(bytes).digest('base64')

export function parseRemotePin(value: unknown): RemotePin {
  const pin = value as RemotePin
  const text = (field: keyof RemotePin, pattern: RegExp) => {
    if (typeof pin?.[field] !== 'string' || !pattern.test(pin[field] as string)) throw new Error('remote-packages.json: ' + field + ' is missing or malformed')
  }
  text('repo', /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/)
  text('branch', /^[\w./-]+$/)
  text('commit', /^[a-f0-9]{40}$/)
  text('baseTag', /^v[\w.-]+$/)
  text('version', /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  if (!Array.isArray(pin.packages) || pin.packages.join() !== [...lanePackages].join()) throw new Error('remote-packages.json: packages must be ' + lanePackages.join(', '))
  const expected = pin.packages.map(name => tarballName(name, pin.version))
  if (Object.keys(pin.tarballs ?? {}).sort().join() !== [...expected].sort().join()) throw new Error('remote-packages.json: tarballs must name exactly ' + expected.join(', '))
  for (const [name, integrity] of Object.entries(pin.tarballs)) {
    if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw new Error('remote-packages.json: ' + name + ' needs a SHA-512 integrity value')
  }
  return pin
}
export const loadRemotePin = () => parseRemotePin(JSON.parse(readFileSync(path.join(beaconRoot, 'remote-packages.json'), 'utf8')))

export function remotePackagesDirectory(pin: RemotePin) {
  const artifactRoot = path.resolve(process.env.WALLET_ARTIFACT_ROOT ?? path.join(sourceRoot, '.artifacts'))
  return path.join(artifactRoot, 'beacon-suite', 'beacon-' + pin.commit.slice(0, 12))
}

/** The tarballs that are missing or differ from the pin, with the reason for each. */
export function remotePackageProblems(pin: RemotePin, directory = remotePackagesDirectory(pin)) {
  const problems: string[] = []
  for (const [name, expected] of Object.entries(pin.tarballs)) {
    const file = path.join(directory, name)
    if (!existsSync(file)) problems.push(name + ' is missing from ' + directory)
    else {
      const actual = sri(readFileSync(file))
      if (actual !== expected) problems.push(name + ' has ' + actual + ', the pin says ' + expected)
    }
  }
  return problems
}

/**
 * How the suite's pin relates to the consumer remote lane (fixtures/remote-sdk.json). Both should
 * name the same commit, and then the tarballs they share must be byte-identical.
 */
export function compareWithConsumerPin(pin: RemotePin, consumer: { commit: string; version: string; tarballs: Record<string, string> }) {
  if (consumer.commit !== pin.commit) {
    return { sameCommit: false, problems: ['The Beacon suite tests ' + pin.commit + ', the consumer remote lane installs ' + consumer.commit] }
  }
  const problems = Object.entries(consumer.tarballs)
    .filter(([name, integrity]) => pin.tarballs[name] !== undefined && pin.tarballs[name] !== integrity)
    .map(([name]) => name + ' differs between e2e/beacon/remote-packages.json and fixtures/remote-sdk.json for the same commit')
  return { sameCommit: true, problems }
}

// The same repacking as scripts/remote-sdk.ts, so one commit gives the same bytes in both places.
const repackScript = `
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

/**
 * Make the pinned tarballs available: reuse verified ones, else build the pinned commit.
 * BEACON_SOURCE may name a local clone that has the commit; otherwise the pinned repository is
 * cloned. A build that does not reproduce the pinned bytes is an error, not a new pin.
 */
export async function acquireRemotePackages(pin = loadRemotePin(), log: (line: string) => void = () => undefined) {
  const directory = remotePackagesDirectory(pin)
  if (remotePackageProblems(pin, directory).length === 0) return directory
  // `npm run sdk:acquire` builds the same commit for the consumer remote lane. Take its tarballs
  // when they are the pinned bytes, instead of building the commit a second time.
  const consumer = loadRemoteSdkConfig()
  if (consumer.beacon.commit === pin.commit) {
    const shared = remoteSdkDir(consumer)
    await mkdir(directory, { recursive: true })
    for (const [name, expected] of Object.entries(pin.tarballs)) {
      const file = path.join(shared, name)
      if (existsSync(file) && sri(readFileSync(file)) === expected) await cp(file, path.join(directory, name))
    }
    if (remotePackageProblems(pin, directory).length === 0) return directory
  }
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'beacon-suite-build-'))
  const run = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) => {
    log('$ ' + command + ' ' + args.join(' '))
    execFileSync(command, args, { cwd, env, stdio: ['ignore', 'ignore', 'inherit'], maxBuffer: 64 * 1024 * 1024 })
  }
  try {
    const repository = path.join(scratch, 'beacon')
    const local = process.env.BEACON_SOURCE
    let epoch: string
    if (local) {
      await mkdir(repository)
      epoch = execFileSync('git', ['-C', local, 'show', '-s', '--format=%ct', pin.commit], { encoding: 'utf8' }).trim()
      execFileSync('sh', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'sh', local, pin.commit, repository], { stdio: ['ignore', 'ignore', 'inherit'] })
    } else {
      run('git', ['clone', '--depth', '1', '--branch', pin.branch, pin.repo, repository], scratch)
      if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim() !== pin.commit) {
        run('git', ['fetch', '--depth', '1', 'origin', pin.commit], repository)
        run('git', ['checkout', pin.commit], repository)
      }
      epoch = execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    }
    const scripts = (JSON.parse(await readFile(path.join(repository, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
    run('./scripts/npm11.sh', ['ci', '--ignore-scripts'], repository, { ...process.env, NPM11_DIR: path.join(scratch, 'npm11') })
    // Before 2a803e05 the wallet lists were generated by `prebuild`; since then build:packages does it.
    if (scripts.prebuild) run('npm', ['run', 'prebuild'], repository)
    run('npm', ['run', 'build:packages'], repository)
    const packed = path.join(scratch, 'packed')
    await mkdir(packed)
    await mkdir(directory, { recursive: true })
    for (const name of pin.packages) {
      const file = execFileSync('npm', ['pack', '--pack-destination', packed], { cwd: path.join(repository, 'packages', name), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .trim().split(/\r?\n/).at(-1)!
      execFileSync('python3', ['-I', '-c', repackScript, path.join(packed, file), path.join(directory, tarballName(name, pin.version)), epoch], { stdio: 'inherit' })
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  const problems = remotePackageProblems(pin, directory)
  if (problems.length) throw new Error('The build of ' + pin.commit + ' does not reproduce the pinned packages: ' + problems.join('; '))
  return directory
}

export type InstalledLane = {
  lane: BeaconLane
  directory: string
  beacon: { name: string; version: string; integrity: string; resolved: string }[]
  packages: number
  manifestSha256: string
  lockSha256: string
}

/** Install a lane with npm ci into a new directory and verify what was installed. */
/** Why the installed Beacon packages are not one copy of each lane package at the lane's version. */
export function installedBeaconProblems(lane: BeaconLane, beacon: readonly { name: string; version: string }[]) {
  const problems: string[] = []
  const names = beacon.map(pkg => pkg.name).sort()
  const expected = lanePackages.map(name => '@ecadlabs/' + name)
  if (names.join() !== expected.join()) problems.push('Lane ' + lane + ' installed ' + names.join(', ') + ' instead of one copy of each of ' + expected.join(', '))
  const wrong = beacon.filter(pkg => pkg.version !== beaconLanes[lane])
  if (wrong.length) problems.push('Lane ' + lane + ' installed ' + wrong.map(pkg => pkg.name + '@' + pkg.version).join(', ') + ' instead of ' + beaconLanes[lane])
  return problems
}

/** `signal` stops npm when the run is interrupted. */
export async function installLane(lane: BeaconLane, parent: string, signal?: AbortSignal): Promise<InstalledLane> {
  const directory = await mkdtemp(path.join(parent, 'beacon-lane-' + lane + '-'))
  const source = path.join(beaconRoot, 'lanes', lane)
  const manifest = await readFile(path.join(source, 'package.json'))
  const lock = await readFile(path.join(source, 'package-lock.json'))
  await writeFile(path.join(directory, 'package.json'), manifest)
  await writeFile(path.join(directory, 'package-lock.json'), lock)
  const pin = lane === 'remote' ? loadRemotePin() : undefined
  if (pin) {
    const problems = remotePackageProblems(pin)
    if (problems.length) throw new Error('Remote Beacon packages are not ready (run `node scripts/run-beacon.ts acquire`): ' + problems.join('; '))
    await mkdir(path.join(directory, '.remote-sdk'))
    for (const name of Object.keys(pin.tarballs)) await cp(path.join(remotePackagesDirectory(pin), name), path.join(directory, '.remote-sdk', name))
  }
  await promisify(execFile)('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: directory, timeout: 10 * 60_000, maxBuffer: 64 * 1024 * 1024, ...(signal ? { signal } : {}) })

  const inventory: { path: string; name: string; version: string }[] = []
  const walk = async (folder: string, relative: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const location = path.join(folder, entry.name)
      const key = relative + '/' + entry.name
      if (entry.isSymbolicLink() || !(await lstat(location)).isDirectory()) throw new Error('Unexpected installed entry: ' + location)
      if (entry.name.startsWith('@')) { await walk(location, key); continue }
      const pkg = JSON.parse(await readFile(path.join(location, 'package.json'), 'utf8')) as { name: string; version: string }
      inventory.push({ path: key, name: pkg.name, version: pkg.version })
      if (existsSync(path.join(location, 'node_modules')) && statSync(path.join(location, 'node_modules')).isDirectory()) await walk(path.join(location, 'node_modules'), key + '/node_modules')
    }
  }
  await walk(path.join(directory, 'node_modules'), 'node_modules')
  const lockJson = JSON.parse(lock.toString())
  const installed = pin
    ? validateRemoteGraph(lockJson, inventory, {
        taquito: { repo: '', ref: '', commit: '', version: '0.0.0', packages: [], registryPackages: [], tarballs: {} },
        beacon: { repo: pin.repo, ref: pin.branch, commit: pin.commit, version: pin.version, packages: pin.packages, tarballs: pin.tarballs }
      } satisfies RemoteSdkConfig)
    : validateGraph(lockJson, inventory)
  const beacon = installed.filter(pkg => pkg.name.startsWith('@ecadlabs/beacon-'))
  const problems = installedBeaconProblems(lane, beacon)
  if (problems.length) throw new Error(problems.join('; '))
  return {
    lane,
    directory,
    beacon: beacon.map(pkg => ({ name: pkg.name, version: pkg.version, integrity: pkg.integrity ?? '', resolved: pkg.resolved ?? '' })),
    packages: installed.length,
    manifestSha256: createHash('sha256').update(manifest).digest('hex'),
    lockSha256: createHash('sha256').update(lock).digest('hex')
  }
}
