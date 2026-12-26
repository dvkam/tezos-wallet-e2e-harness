import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { chainExitCode } from './chain-verdict.ts'
import { isRemoteLane, laneVersions, prepareWorkspace, type ConsumerLane } from './consumer-workspace.ts'
import { loadRemoteSdkConfig } from './remote-sdk.ts'

// Runs the SDK chain suite for one lane. It uses the same isolated workspace, lane lockfile and
// installed-graph check as the wallet runners, then drives Taquito against Tezbox with no wallet.

const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

export function parseChainArgs(argv: readonly string[]) {
  let lane = 'stable'
  let only: string | undefined
  let control: string | undefined
  let seed: string | undefined
  let baseline: string | undefined
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error('Missing value for ' + flag)
    if (flag === '--lane') lane = value
    else if (flag === '--only') only = value
    else if (flag === '--control') control = value
    else if (flag === '--seed') seed = value
    else if (flag === '--baseline') baseline = value
    else throw new Error('Use --lane stable|candidate|remote|historical [--only case,...] [--control name [--baseline report]] [--seed n]')
  }
  if (!Object.hasOwn(laneVersions, lane)) throw new Error('Unknown consumer lane: ' + lane)
  if (only !== undefined && !/^[a-z0-9.,-]+$/.test(only)) throw new Error('--only takes case ids or prefixes separated by commas')
  if (control !== undefined && !/^[a-z0-9-]+$/.test(control)) throw new Error('--control takes one control name')
  if (seed !== undefined && !/^\d{1,10}$/.test(seed)) throw new Error('--seed takes a nonnegative integer')
  if (baseline !== undefined && control === undefined) throw new Error('--baseline belongs to --control')
  return { lane: lane as ConsumerLane, only, control, seed, baseline }
}

type ChainReport = {
  suite: 'sdk-chain'
  status: 'running' | 'failed' | 'interrupted' | 'chain-passed' | 'chain-known-failures' | 'chain-failed' | 'control-caught' | 'control-missed'
  lane: ConsumerLane
  taquito: string
  node: string
  os: { type: string; release: string; architecture: string }
  sandboxRun: string
  only?: string
  seed?: string
  stage?: string
  harnessCommit?: string
  dirtySource?: boolean
  temporaryWorkspace?: string
  sourceSha256?: string
  startedAt: string
  finishedAt?: string
  durationSeconds?: number
  chain?: unknown
  control?: unknown
  error?: string
  sandboxCleanupError?: string
  cleanupError?: string
}

export async function runChain(argv: readonly string[]) {
  process.chdir(sourceRoot)
  const { lane, only, control, seed, baseline } = parseChainArgs(argv)
  const sandboxRun = randomUUID()
  await mkdir('reports', { recursive: true })
  const directory = await mkdtemp(path.resolve('reports', 'sdk-chain-' + lane + '-'))
  const started = Date.now()
  const report: ChainReport = {
    suite: 'sdk-chain', status: 'running', lane, taquito: laneVersions[lane].taquito, node: process.version,
    os: { type: os.type(), release: os.release(), architecture: os.arch() }, sandboxRun,
    ...(only ? { only } : {}), ...(seed ? { seed } : {}), startedAt: new Date(started).toISOString()
  }
  console.log('Report directory: ' + directory)

  let workspace: string | undefined
  let temporaryDirectory: string | undefined
  let child: ChildProcess | undefined
  let interrupted = false
  let sandboxAttempted = false
  function signalGroup(pid: number, signal: NodeJS.Signals) {
    try { process.kill(-pid, signal) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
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

  async function run(stage: string, command: string, args: string[]) {
    if (interrupted) throw new Error('Run interrupted')
    report.stage = stage
    await new Promise<void>((resolve, reject) => {
      const spawned = child = spawn(command, args, {
        detached: true, cwd: workspace, stdio: 'inherit',
        env: {
          ...process.env,
          ...(temporaryDirectory ? { TMPDIR: temporaryDirectory } : {}),
          CHAIN_LANE: lane, CHAIN_REPORT_DIR: directory, CHAIN_RUN_ID: sandboxRun,
          CHAIN_ONLY: only ?? '', CHAIN_SEED: seed ?? ''
        }
      })
      spawned.once('error', reject)
      spawned.once('close', (code, signal) => {
        if (spawned.pid) signalGroup(spawned.pid, 'SIGKILL')
        child = undefined
        if (code === 0 && !interrupted) resolve()
        else reject(new Error(stage + ' failed (' + (signal ?? code) + ')'))
      })
    })
  }

  try {
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: sourceRoot })
    report.harnessCommit = (await git('rev-parse', 'HEAD')).stdout.trim()
    report.dirtySource = Boolean((await git('status', '--porcelain')).stdout.trim())
    const prepared = await prepareWorkspace({ sourceRoot, lane, reportDirectory: directory })
    workspace = prepared.workspace
    temporaryDirectory = prepared.temporaryDirectory
    report.temporaryWorkspace = workspace
    report.sourceSha256 = prepared.sourceSha256

    await run('install', 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
    await run('installed graph', process.execPath, ['scripts/verify-installed.ts', lane, path.join(directory, 'installed-graph.json')])
    await run('typecheck', 'node_modules/.bin/tsc', ['--noEmit'])

    let controlModule: typeof import('../e2e/chain/controls.ts') | undefined
    if (control) {
      controlModule = await import(pathToFileURL(path.join(workspace, 'e2e/chain/controls.ts')).href)
      report.control = await controlModule!.applyControl(workspace, control)
    }
    sandboxAttempted = true
    await run('chain', process.execPath, ['e2e/chain/run-cases.ts'])
    const evidence: unknown = JSON.parse(await readFile(path.join(directory, 'chain.json'), 'utf8'))
    const { chainVerdict }: typeof import('./chain-verdict.ts') =
      await import(pathToFileURL(path.join(workspace, 'scripts/chain-verdict.ts')).href)
    const verdict = chainVerdict(evidence, {
      lane, sandboxRun, taquito: laneVersions[lane].taquito,
      ...(isRemoteLane(lane) ? { commit: loadRemoteSdkConfig().taquito.commit } : {})
    })
    report.chain = verdict
    report.stage = 'chain'
    if (control && controlModule) {
      const observationsOf = (value: unknown) => Object.fromEntries(
        ((value as { cases?: { id: string; observation: unknown }[] }).cases ?? []).map(item => [item.id, item.observation]))
      let baselineObservations: Record<string, unknown> | undefined
      if (baseline) {
        const directory = path.resolve(sourceRoot, baseline)
        const other = JSON.parse(await readFile(path.join(directory, 'result.json'), 'utf8')) as { suite?: string; lane?: string; control?: unknown; status?: string }
        if (other.suite !== 'sdk-chain' || other.lane !== lane || other.control) throw new Error('The baseline must be an unaltered sdk-chain run of lane ' + lane)
        baselineObservations = observationsOf(JSON.parse(await readFile(path.join(directory, 'chain.json'), 'utf8')))
      }
      const judged = controlModule.judgeControl(control, verdict, { run: observationsOf(evidence), baseline: baselineObservations })
      report.control = { ...(report.control as object), ...judged }
      report.status = judged.caught ? 'control-caught' : 'control-missed'
    } else {
      report.status = verdict.status
    }
    console.log(verdict.counts.passed + ' of ' + verdict.counts.expected + ' cases passed, ' + verdict.counts.failed +
      ' failed, ' + verdict.counts.error + ' crashed, ' + verdict.counts.notRun + ' not run')
    for (const reason of verdict.reasons) console.log('  ' + reason)
    // Known failures are never hidden: each one is printed, and result.json keeps the list.
    for (const item of verdict.knownFailures) console.log('  Known failure: ' + item.case + ' (' + item.check + '). ' + item.reason)
  } catch (error) {
    report.status = interrupted ? 'interrupted' : 'failed'
    report.error = String(error)
    console.error(report.error)
  } finally {
    if (sandboxAttempted) {
      try {
        const docker = (...args: string[]) => promisify(execFile)('docker', args, { timeout: 20_000 })
        const { stdout } = await docker('ps', '-aq', '--filter', 'label=tezos-wallet-e2e.run=' + sandboxRun)
        const ids = stdout.trim().split(/\s+/).filter(Boolean)
        if (ids.length) await docker('rm', '-f', ...ids)
      } catch (error) {
        report.sandboxCleanupError = String(error)
        report.status = 'failed'
      }
    }
    if (workspace) {
      try { await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
      catch (error) { report.cleanupError = String(error); report.status = 'failed' }
    }
    if (interrupted) report.status = 'interrupted'
    report.finishedAt = new Date().toISOString()
    report.durationSeconds = Math.round((Date.now() - started) / 1000)
    writeFileSync(path.join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n')
    process.exitCode = chainExitCode(report.status)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    console.log(report.status + ': ' + directory)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runChain(process.argv.slice(2))
}
