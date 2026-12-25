import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { ensureDiskSpace } from './disk-space.mjs'
import { beaconTarballName, loadRemoteSdkConfig, remoteSdkDir, taquitoTarballName, verifyRemoteSdk } from './remote-sdk.ts'

export const laneVersions = {
  stable: { beacon: '4.8.5-ecad', taquito: '25.1.1' },
  candidate: { beacon: '4.9.0-ecad', taquito: '25.2.0' },
  remote: { beacon: '4.9.0-ecad', taquito: '25.2.0', remote: true },
  historical: { beacon: '4.8.4-ecad', taquito: '25.1.0' }
} as const
export type ConsumerLane = keyof typeof laneVersions
export const isRemoteLane = (lane: ConsumerLane) => lane === 'remote'
const modes = ['lifecycle', 'network', 'transfer', 'check', 'wire', 'shadownet-network', 'requests', 'picker', 'shadownet-control', 'shadownet-transfer'] as const

export function parseRunArgs(args: readonly string[]) {
  const mode = modes.find(candidate => candidate === (args[0] ?? 'lifecycle'))
  if (!mode) throw new Error('Expected a mode: ' + modes.join(', '))
  const rest = args.slice(1)
  if (rest.length && (rest.length !== 2 || rest[0] !== '--lane')) throw new Error('Use --lane stable|candidate|remote|historical')
  const lane = rest[1] ?? 'stable'
  if (!Object.hasOwn(laneVersions, lane)) throw new Error('Unknown consumer lane: ' + lane)
  return { mode, lane: lane as ConsumerLane }
}
export function parseRepeatCount(raw: string | undefined, fallback = 3): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid repeat count: ${raw} (expected a positive integer)`)
  }
  return value
}
export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

// These directories contain the runnable harness and the docs its tests check. Never snapshot .env files, profiles or reports.
const directories = ['src', 'e2e', 'lib', 'tests', 'scripts', 'public', 'fixtures', 'formal', 'consumers', 'docs']
const rootFiles = ['index.html', 'sandbox.html', 'shadownet.html', 'requests.html', 'kukai-tezbox.html', 'desktop-tezbox.html', 'playwright.shadownet.config.ts', 'playwright.requests.config.ts', 'baseline.json', 'tsconfig.json', 'vite.config.ts', 'playwright.config.ts', 'playwright.sandbox.config.ts']

async function filesBelow(directory: string, prefix = ''): Promise<string[]> {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['__pycache__', 'node_modules', 'dist'].includes(entry.name)) continue
    const relative = path.join(prefix, entry.name)
    if (entry.isSymbolicLink()) throw new Error('Source symlinks are not supported: ' + relative)
    if (entry.isDirectory()) files.push(...await filesBelow(path.join(directory, entry.name), relative))
    else if (entry.isFile()) files.push(relative)
  }
  return files
}
export async function prepareWorkspace({ sourceRoot, lane, reportDirectory, extraRootFiles = [] }: {
  sourceRoot: string
  lane: ConsumerLane
  reportDirectory: string
  extraRootFiles?: readonly string[]
}) {
  const temporaryRoot = path.resolve(tmpdir())
  await ensureDiskSpace([temporaryRoot, reportDirectory])
  const workspace = await mkdtemp(path.join(temporaryRoot, 'temple-consumer-'))
  try {
    const temporaryDirectory = path.join(workspace, '.tmp')
    await mkdir(temporaryDirectory)
    const sourceHashes: Record<string, string> = {}
    for (const name of directories) {
      const source = path.join(sourceRoot, name)
      let files
      try { files = await filesBelow(source) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && name === 'formal') continue; throw error }
      for (const file of files) {
        const relative = path.join(name, file)
        const body = await readFile(path.join(sourceRoot, relative))
        await mkdir(path.dirname(path.join(workspace, relative)), { recursive: true })
        await writeFile(path.join(workspace, relative), body)
        sourceHashes[relative] = sha256(body)
      }
    }
    for (const name of [...rootFiles, ...extraRootFiles]) {
      const body = await readFile(path.join(sourceRoot, name))
      await writeFile(path.join(workspace, name), body)
      sourceHashes[name] = sha256(body)
    }
    for (const name of ['package.json', 'package-lock.json']) {
      await cp(path.join(sourceRoot, 'consumers', lane, name), path.join(workspace, name))
      await cp(path.join(workspace, name), path.join(reportDirectory, name))
    }
    if (isRemoteLane(lane)) {
      const config = loadRemoteSdkConfig()
      const verified = verifyRemoteSdk(config)
      await writeFile(path.join(reportDirectory, 'remote-sdk.json'), JSON.stringify({
        taquito: { repo: config.taquito.repo, ...verified.taquito },
        beacon: { repo: config.beacon.repo, ...verified.beacon }
      }, null, 2) + '\n')
      const sdkDestination = path.join(workspace, '.remote-sdk')
      await mkdir(sdkDestination, { recursive: true })
      const sdkSource = remoteSdkDir(config)
      for (const pkg of config.taquito.packages) {
        const filename = taquitoTarballName(pkg, config.taquito.version)
        await cp(path.join(sdkSource, filename), path.join(sdkDestination, filename))
      }
      for (const pkg of config.beacon.packages) {
        const filename = beaconTarballName(pkg, config.beacon.version)
        await cp(path.join(sdkSource, filename), path.join(sdkDestination, filename))
      }
    }
    const snapshot = JSON.stringify(Object.fromEntries(Object.entries(sourceHashes).sort()), null, 2) + '\n'
    await writeFile(path.join(reportDirectory, 'source-files.json'), snapshot)
    return { workspace, temporaryDirectory, sourceSha256: sha256(snapshot) }
  } catch (error) {
    await rm(workspace, { recursive: true, force: true })
    throw error
  }
}
