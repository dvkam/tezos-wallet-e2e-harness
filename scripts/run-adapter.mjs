import { execFile, fork, spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import os from 'node:os'
import { createRequire } from 'node:module'
import { publishAdapterResult } from './adapter-publication.mjs'
import { cleanupOwnedBrowsers } from './adapter-cleanup.mjs'
import path from 'node:path'
import { parseRunArgs, prepareWorkspace } from './consumer-workspace.mjs'
import { kukaiHostedOrigin } from '../lib/kukai-hosted-origin.mjs'
import { kukaiTezboxKind } from '../lib/kukai-tezbox.mjs'

const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
process.chdir(sourceRoot)
const adapter = process.argv[2]
if (!['kukai', 'kukai-hosted', 'kukai-tezbox', 'umami'].includes(adapter)) throw new Error('Expected kukai, kukai-hosted, kukai-tezbox, or umami')
const hosted = adapter === 'kukai-hosted'
const tezbox = adapter === 'kukai-tezbox'
const wallet = hosted || tezbox ? 'kukai' : adapter
const sandboxRun = tezbox ? randomUUID() : undefined
const { lane } = parseRunArgs(['lifecycle', ...process.argv.slice(3)])
await mkdir('reports', { recursive: true })
const directory = await mkdtemp(path.resolve('reports', adapter + (tezbox ? '-transfer-' : '-lifecycle-')))
const profiles = path.join(directory, 'profiles')
const artifactRoot = path.resolve(process.env.WALLET_ARTIFACT_ROOT ?? '.artifacts')
const variantRoot = path.resolve(process.env.KUKAI_TEZBOX_ARTIFACT_ROOT ?? path.join(artifactRoot, 'kukai-tezbox'))
const report = { status: 'running', wallet, lane, node: process.version,
  os: { type: os.type(), release: os.release(), architecture: os.arch() } }
if (hosted) {
  report.distribution = 'hosted'
  report.walletOrigin = kukaiHostedOrigin
}
if (tezbox) {
  report.distribution = kukaiTezboxKind
  report.qualifiesPinned = false
  report.sandboxRun = sandboxRun
}
console.log('Report directory: ' + directory)
let workspace
let temporaryDirectory
let child
let interrupted = false
const servers = []
function signalGroup(pid, signal) {
  try { process.kill(-pid, signal) }
  catch (error) { if (error.code !== 'ESRCH') throw error }
}
function interrupt() {
  interrupted = true
  if (child?.pid) {
    const pid = child.pid
    signalGroup(pid, 'SIGTERM')
    setTimeout(() => { if (child?.pid === pid) signalGroup(pid, 'SIGKILL') }, 5000).unref()
  }
}
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
const env = () => ({ ...process.env, WALLET_REPORT_DIR: directory, WALLET_PROFILE_ROOT: profiles,
  ...(temporaryDirectory ? { TMPDIR: temporaryDirectory } : {}),
  WALLET_ARTIFACT_ROOT: artifactRoot, WALLET_APP_ORIGIN: report.appOrigin ?? '',
  KUKAI_WALLET_ORIGIN: report.walletOrigin ?? '', KUKAI_DISTRIBUTION: hosted ? 'hosted' : tezbox ? kukaiTezboxKind : 'pinned',
  ...(tezbox ? { KUKAI_TEZBOX_ARTIFACT_ROOT: variantRoot, KUKAI_TEZBOX_RUN_ID: sandboxRun } : {}) })
async function run(stage, command, args) {
  if (interrupted) throw new Error('Run interrupted')
  report.stage = stage
  writeFileSync(path.join(directory, 'progress.json'), JSON.stringify(report, null, 2))
  await new Promise((resolve, reject) => {
    child = spawn(command, args, { cwd: workspace, env: env(), detached: true, stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      const pid = child.pid
      // A worker can exit before its subprocesses. Reap its owned process group.
      if (pid) signalGroup(pid, 'SIGKILL')
      child = undefined
      if (code === 0 && !interrupted) resolve()
      else reject(new Error(stage + ' failed (' + (signal ?? code) + ')'))
    })
  })
}
async function startServer(script, cwd) {
  if (interrupted) throw new Error('Run interrupted')
  const process = fork(script, [], { cwd, env: env(), detached: true,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  const closed = new Promise(resolve => process.once('close', resolve))
  servers.push({ process, closed })
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(script + ' startup timeout')), 15_000)
    process.once('message', message => {
      clearTimeout(timer)
      if (typeof message === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(message)) resolve(message)
      else reject(new Error('Server must report a loopback origin'))
    })
    process.once('error', error => { clearTimeout(timer); reject(error) })
    process.once('close', code => { clearTimeout(timer); reject(new Error(script + ' exited (' + code + ')')) })
  })
}
async function verifyArtifact() {
  if (interrupted) throw new Error('Run interrupted')
  const { stdout } = await promisify(execFile)(process.execPath,
    [path.join(sourceRoot, 'scripts', wallet + '-artifact.mjs'), ...(tezbox ? ['--tezbox'] : [])],
    { env: env(), maxBuffer: 4 * 1024 * 1024, timeout: 30_000 })
  return JSON.parse(stdout)
}
async function measurements() {
  const artifacts = path.join(directory, 'artifacts')
  const entries = await readdir(artifacts, { withFileTypes: true })
  const result = []
  for (const entry of entries.filter(entry => entry.isDirectory() && entry.name.startsWith(wallet + '-'))) {
    try { result.push(JSON.parse(await readFile(path.join(artifacts, entry.name, 'measurement.json'), 'utf8'))) }
    catch (error) { report.measurementReadErrors ??= []; report.measurementReadErrors.push(String(error)) }
  }
  return result
}

try {
  await mkdir(profiles)
  const git = (...args) => promisify(execFile)('git', args, { cwd: sourceRoot })
  report.harnessCommit = (await git('rev-parse', 'HEAD')).stdout.trim()
  report.dirtySource = Boolean((await git('status', '--porcelain')).stdout.trim())
  if (!hosted) report.artifact = await verifyArtifact()
  if (tezbox) await writeFileSync(path.join(directory, 'variant-artifact.json'), await readFile(path.join(variantRoot, 'artifact.json')))
  const prepared = await prepareWorkspace({ sourceRoot, lane, reportDirectory: directory,
    extraRootFiles: ['playwright.' + wallet + '.config.ts'] })
  workspace = prepared.workspace
  temporaryDirectory = prepared.temporaryDirectory
  report.temporaryWorkspace = workspace
  report.sourceSha256 = prepared.sourceSha256
  await run('install', 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
  await run('installed graph', process.execPath, ['scripts/verify-installed.ts', lane, path.join(directory, 'installed-graph.json'), '--browser'])
  await run('build', 'npm', ['run', 'build'])
  report.appOrigin = await startServer('scripts/temple-preview.mjs', workspace)
  if (wallet === 'kukai' && !hosted) report.walletOrigin = await startServer('scripts/kukai-serve.mjs', sourceRoot)
  try {
    await run(tezbox ? 'transfer' : 'lifecycle', 'node_modules/.bin/playwright', ['test', '--config=playwright.' + wallet + '.config.ts'])
  } catch (error) { report.workflowError = String(error) }
  report.attempts = await measurements()
  const { stats } = JSON.parse(await readFile(path.join(directory, 'playwright.json'), 'utf8'))
  report.stats = stats
  const module = await import(pathToFileURL(path.join(workspace, 'scripts', adapter + '-verdict.ts')).href)
  if (tezbox) report.transfer = module.kukaiTezboxVerdict(report.attempts, stats, sandboxRun)
  else report.lifecycle = module[hosted ? 'kukaiHostedVerdict' : wallet + 'Verdict'](report.attempts, stats)
  if (!hosted) {
    report.artifactAfter = await verifyArtifact()
    if (JSON.stringify(report.artifact) !== JSON.stringify(report.artifactAfter)) throw new Error('Wallet artifact changed during run')
  }
  report.status = report.workflowError ? 'failed' : (report.transfer ?? report.lifecycle).status
} catch (error) {
  report.status = 'failed'
  report.error = String(error)
  console.error(report.error)
} finally {
  for (const server of servers.reverse()) {
    try {
      if (server.process.exitCode === null && server.process.signalCode === null) {
        signalGroup(server.process.pid, 'SIGTERM')
        const timeout = setTimeout(() => signalGroup(server.process.pid, 'SIGKILL'), 5000)
        try { await server.closed } finally { clearTimeout(timeout) }
      }
    } catch (error) { report.serverCleanupError = String(error); report.status = 'failed' }
  }
  if (wallet === 'umami' && workspace) {
    try {
      await promisify(execFile)(process.execPath, [path.join(workspace, 'scripts/umami-cleanup.ts'), directory, profiles])
    } catch (error) { report.walletCleanupError = String(error); report.status = 'failed' }
  }
  if (tezbox && report.stage === 'transfer') {
    try {
      const docker = (...args) => promisify(execFile)('docker', args, { timeout: 10_000 })
      const { stdout } = await docker('ps', '-aq', '--filter', 'label=tezos-wallet-e2e.run=' + sandboxRun)
      const ids = stdout.trim().split('\n').filter(Boolean)
      if (ids.length) await docker('rm', '-f', ...ids)
    } catch (error) { report.sandboxCleanupError = String(error); report.status = 'failed' }
  }
  if (workspace) {
    try {
      const require = createRequire(path.join(workspace, 'package.json'))
      const { chromium } = require('@playwright/test')
      report.browserCleanup = await cleanupOwnedBrowsers(profiles, chromium.executablePath())
    } catch (error) {
      // If installation never completed no browser could have launched.
      if (!['install', undefined].includes(report.stage)) {
        report.browserCleanupError = String(error); report.status = 'failed'
      }
    }
  }
  for (const owned of [profiles, workspace].filter(Boolean)) {
    try { await rm(owned, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
    catch (error) { report.cleanupError = String(error); report.status = 'failed' }
  }
  process.exitCode = publishAdapterResult(report, interrupted, path.join(directory, 'result.json'))
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
  console.log(report.status + ': ' + directory)
}
