import { execFile, fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { kukaiHostedOrigin } from '../lib/kukai-hosted-origin.mjs'
import { kukaiTezboxKind } from '../lib/kukai-tezbox.mjs'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'
import { cleanupOwnedBrowsers } from './adapter-cleanup.ts'
import { publishAdapterResult } from './adapter-publication.ts'
import { parseRepeatCount, parseRunArgs, prepareWorkspace, sha256, type ConsumerLane } from './consumer-workspace.ts'
import { describeSummary, summarizeAttempts } from './failure-summary.ts'
import { openRunLog, runLogged, signalGroup, teeOutput } from './run-child.ts'
import { removeOwnedContainers } from './sandbox-cleanup.ts'
import { execFileTimed } from './timed-exec.ts'
import { acquireRunLock, defaultRunLock, describeRunProcess, needsRunLock, runProcesses } from './run-mutex.ts'
import { runReportSchemaVersion, type RunReport, type RunStage, type RunStatus } from './run-report.ts'

const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const desktopTezboxTarget = (wallet: string) => wallet + '-tezbox'
const adapterTargets: readonly string[] = ['kukai', 'kukai-hosted', 'kukai-tezbox',
  ...desktopWalletNames, ...desktopWalletNames.map(desktopTezboxTarget)]

const bounded = {
  config: 'bounded-transfer',
  prefix: 'temple-bounded-transfer-',
  file: 'bounded-transfer.json',
  verdict: 'bounded-transfer-verdict.ts',
  key: 'boundedTransfer'
} as const

const templeEvidenceModes = {
  'shadownet-control': bounded,
  'shadownet-transfer': bounded,
  'shadownet-network': { config: 'shadownet', prefix: 'temple-shadownet-', file: 'shadownet.json', verdict: 'shadownet-verdict.ts', key: 'shadownet' },
  requests: { config: 'requests', prefix: 'temple-requests-', file: 'requests.json', verdict: 'requests-verdict.ts', key: 'requests' },
  picker: { config: 'picker', prefix: 'temple-picker-', file: 'picker.json', verdict: 'picker-verdict.ts', key: 'picker' }
} as const

function parseWalletArgs(argv: readonly string[]): {
  kind: 'temple' | 'adapter'
  target: string
  lane: ConsumerLane
  repeatsOverride?: number
} {
  const target = argv[0] ?? 'lifecycle'
  const rest: string[] = []
  let repeatsOverride: number | undefined
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--repeats') {
      repeatsOverride = parseRepeatCount(argv[i + 1])
      i++
    } else {
      rest.push(argv[i]!)
    }
  }
  if (adapterTargets.includes(target)) {
    const { lane } = parseRunArgs(['lifecycle', ...rest])
    return { kind: 'adapter', target, lane, repeatsOverride }
  }
  const { mode, lane } = parseRunArgs([target, ...rest])
  return { kind: 'temple', target: mode, lane, repeatsOverride }
}

export async function runWallet(argv: readonly string[]) {
  const started = Date.now()
  process.chdir(sourceRoot)
  const { kind, target, lane, repeatsOverride } = parseWalletArgs(argv)
  const isAdapter = kind === 'adapter'
  const adapter = isAdapter ? target : undefined
  const kukaiTezbox = adapter === 'kukai-tezbox'
  const desktopWallet = desktopWalletNames.find(name => adapter === name || adapter === desktopTezboxTarget(name))
  const desktopTezbox = desktopWallet !== undefined && adapter === desktopTezboxTarget(desktopWallet)
  const hosted = adapter === 'kukai-hosted'
  const tezbox = kukaiTezbox || desktopTezbox
  const mode = isAdapter ? (tezbox ? 'transfer' : 'lifecycle') : target
  const adapterWallet = adapter ? (desktopWallet ?? 'kukai') : undefined
  // Every desktop wallet shares one Playwright config, cleanup and verdict family.
  const adapterFamily = desktopWallet ? 'desktop' : 'kukai'
  const storePicker = !isAdapter && mode === 'picker' && Boolean(process.env.TEMPLE_STORE_CHROME)
  const sandboxRun = tezbox || (!isAdapter && (mode === 'network' || mode === 'transfer' || mode === 'shadownet-control'))
    ? randomUUID()
    : undefined

  const multiAttempt = isAdapter ? !hosted && !tezbox : mode === 'lifecycle'
  if (!multiAttempt && repeatsOverride !== undefined && repeatsOverride !== 1) {
    throw new Error(`--repeats is only supported for multi-attempt lifecycle runs (got ${repeatsOverride} for ${target})`)
  }
  const repeats = multiAttempt
    ? (repeatsOverride ?? parseRepeatCount(process.env.WALLET_REPEATS ?? process.env.TEMPLE_REPEATS, 3))
    : 1

  const evidenceMode = !isAdapter && Object.hasOwn(templeEvidenceModes, mode)
    ? templeEvidenceModes[mode as keyof typeof templeEvidenceModes]
    : undefined

  await mkdir('reports', { recursive: true })
  const dirPrefix = isAdapter
    ? adapter + (tezbox ? '-transfer-' : '-lifecycle-')
    : 'temple-' + mode + '-'
  const directory = await mkdtemp(path.resolve('reports', dirPrefix))
  const profiles = path.join(directory, 'profiles')
  const artifactRoot = path.resolve(process.env.WALLET_ARTIFACT_ROOT ?? '.artifacts')
  const variantRoot = path.resolve(process.env.KUKAI_TEZBOX_ARTIFACT_ROOT ?? path.join(artifactRoot, 'kukai-tezbox'))

  // The log keeps every line the run prints: runner notes with a time, child output as written.
  const log = openRunLog(path.join(directory, 'run.log'))
  const say = (text: string) => { console.log(text); log.note(text) }
  const complain = (text: string) => { console.error(text); log.note(text) }
  // A closed terminal must not stop cleanup. The log still receives the output.
  const ignoreClosedTerminal = () => {}
  process.stdout.on('error', ignoreClosedTerminal)
  process.stderr.on('error', ignoreClosedTerminal)

  const hostLoad = () => os.loadavg().map(value => Math.round(value * 100) / 100)
  const report: RunReport = {
    status: 'running' as RunStatus,
    schemaVersion: runReportSchemaVersion,
    runId: randomUUID(),
    startedAt: new Date(started).toISOString(),
    log: path.basename(log.file),
    host: { cpus: os.availableParallelism(), loadAverage: { start: hostLoad() } },
    stages: [],
    lane,
    node: process.version,
    os: { type: os.type(), release: os.release(), architecture: os.arch() },
    ...(isAdapter ? { wallet: adapterWallet } : { stage: 'install', scope: 'Temple ' + mode })
  }
  if (hosted) {
    report.distribution = 'hosted'
    report.walletOrigin = kukaiHostedOrigin
  }
  if (kukaiTezbox) {
    report.distribution = kukaiTezboxKind
    report.qualifiesPinned = false
  }
  if (sandboxRun) report.sandboxRun = sandboxRun
  say('Report directory: ' + directory)
  log.note('run ' + report.runId + ': ' + target + ' --lane ' + lane)
  log.note('host load average ' + report.host.loadAverage.start.join(' ') + ' on ' + report.host.cpus + ' CPUs')

  let workspace: string | undefined
  let temporaryDirectory: string | undefined
  let templeWallet: Extract<RunReport['wallet'], { directory: string }> | undefined
  let sandboxAttempted = false
  let child: ChildProcess | undefined
  let interrupted = false
  // Every run with a real wallet holds one machine-wide lock.
  let runLock: ReturnType<typeof acquireRunLock> | undefined
  const servers: { process: ChildProcess; closed: Promise<void> }[] = []

  function interrupt() {
    interrupted = true
    if (child?.pid) {
      const pid = child.pid
      signalGroup(pid, 'SIGTERM')
      setTimeout(() => {
        if (child?.pid === pid) signalGroup(pid, 'SIGKILL')
      }, 5000).unref()
    }
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)

  // A local copy of the pinned archive, such as MARONI_DEB. Its digest is still checked against the pin.
  const desktopArchiveVariable = (desktopWallet ?? '').toUpperCase() + '_DEB'
  const desktopArchiveOverride = desktopWallet ? process.env[desktopArchiveVariable] : undefined
  const childEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    ...(temporaryDirectory ? { TMPDIR: temporaryDirectory } : {}),
    WALLET_REPORT_DIR: directory,
    WALLET_RUN_ID: report.runId,
    WALLET_PROFILE_ROOT: profiles,
    WALLET_ARTIFACT_ROOT: artifactRoot,
    WALLET_APP_ORIGIN: report.appOrigin ?? '',
    WALLET_REPEATS: String(repeats),
    TEMPLE_REPORT_DIR: directory,
    TEMPLE_SOURCE_ROOT: sourceRoot,
    TEMPLE_PROFILE_ROOT: profiles,
    TEMPLE_REPEATS: String(repeats),
    TEMPLE_PICKER: mode === 'picker' ? 'default' : 'custom',
    TEMPLE_SANDBOX_MODE: mode,
    TEMPLE_APP_ORIGIN: report.appOrigin ?? '',
    TEMPLE_DIRECT_PREVIEW_PORT: '',
    TEMPLE_EXTENSION_DIR: templeWallet && !storePicker && templeWallet.directory
      ? path.resolve(sourceRoot, templeWallet.directory)
      : '',
    KUKAI_WALLET_ORIGIN: report.walletOrigin ?? '',
    KUKAI_DISTRIBUTION: hosted ? 'hosted' : kukaiTezbox ? kukaiTezboxKind : 'pinned',
    DESKTOP_WALLET: desktopWallet ?? '',
    ...(desktopArchiveOverride ? { [desktopArchiveVariable]: path.resolve(desktopArchiveOverride) } : {}),
    ...(sandboxRun && !isAdapter ? { TEMPLE_SANDBOX_RUN_ID: sandboxRun } : {}),
    ...(kukaiTezbox ? { KUKAI_TEZBOX_ARTIFACT_ROOT: variantRoot, KUKAI_TEZBOX_RUN_ID: sandboxRun } : {}),
    DESKTOP_TEZBOX_RUN_ID: desktopTezbox ? sandboxRun : '',
  })

  async function run(stage: string, command: string, args: string[]) {
    if (interrupted) throw new Error('Run interrupted')
    report.stage = stage
    const record: RunStage = { stage, startedAt: new Date().toISOString(), loadAverage: hostLoad()[0]!, outcome: 'running' }
    report.stages.push(record)
    writeFileSync(path.join(directory, 'progress.json.tmp'), JSON.stringify(report, null, 2) + '\n')
    renameSync(path.join(directory, 'progress.json.tmp'), path.join(directory, 'progress.json'))
    log.note('stage ' + stage + ' started: ' + [command, ...args].join(' '))
    const began = performance.now()
    try {
      const { code, signal, outputHeld } = await runLogged(command, args, {
        cwd: workspace,
        env: childEnv(),
        log,
        onSpawn: spawned => { child = spawned },
        onExit: () => { child = undefined }
      })
      record.exit = signal ?? code
      if (outputHeld) record.outputHeldAfterExit = true
      if (code !== 0 || interrupted) throw new Error(stage + ' failed (' + (signal ?? code) + ')')
      record.outcome = 'passed'
    } catch (error) {
      record.outcome = interrupted ? 'interrupted' : 'failed'
      throw error
    } finally {
      child = undefined
      record.durationMs = Math.round(performance.now() - began)
      log.note('stage ' + stage + ' ' + record.outcome + ' after ' + record.durationMs + ' ms' +
        (record.outputHeldAfterExit ? '; a surviving process still held its output' : ''))
    }
  }

  async function startServer(script: string, cwd: string) {
    if (interrupted) throw new Error('Run interrupted')
    const server = fork(script, [], {
      cwd,
      env: childEnv(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    teeOutput(server, log)
    const closed = new Promise<void>(resolve => server.once('close', () => resolve()))
    servers.push({ process: server, closed })
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(script + ' startup timeout')), 15_000)
      server.once('message', message => {
        clearTimeout(timer)
        if (typeof message === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(message)) resolve(message)
        else reject(new Error('Server must report a loopback origin'))
      })
      server.once('error', error => { clearTimeout(timer); reject(error) })
      server.once('close', code => { clearTimeout(timer); reject(new Error(script + ' exited (' + code + ')')) })
    })
  }

  async function verifyTempleArtifact(stage: string, activeWorkspace: string) {
    for (const name of ['baseline.json', 'scripts/temple_artifact.py']) {
      const original = await readFile(path.join(sourceRoot, name))
      const selected = await readFile(path.join(activeWorkspace, name))
      if (sha256(original) !== sha256(selected)) throw new Error('Artifact verification input changed: ' + name)
    }
    await run(stage, 'python3', [path.join(sourceRoot, 'scripts/temple_artifact.py')])
  }

  async function verifyAdapterArtifact(): Promise<unknown> {
    if (interrupted) throw new Error('Run interrupted')
    // A stop at the time limit names itself. It must not read as a failed artifact verification.
    const { stdout } = await execFileTimed(
      process.execPath,
      [path.join(sourceRoot, 'scripts', adapterFamily + '-artifact.mjs'), ...(kukaiTezbox ? ['--tezbox'] : desktopWallet ? ['--wallet', desktopWallet] : [])],
      { env: childEnv(), maxBuffer: 4 * 1024 * 1024, timeout: 30_000 }
    )
    return JSON.parse(stdout)
  }

  async function collectMeasurements(prefix: string): Promise<unknown[]> {
    const artifacts = path.join(directory, 'artifacts')
    const entries = await readdir(artifacts, { withFileTypes: true })
    const result: unknown[] = []
    for (const entry of entries.filter(item => item.isDirectory() && item.name.startsWith(prefix))) {
      try {
        result.push(JSON.parse(await readFile(path.join(artifacts, entry.name, 'measurement.json'), 'utf8')))
      } catch (error) {
        report.measurementReadErrors ??= []
        report.measurementReadErrors.push(String(error))
      }
    }
    return result
  }

  try {
    if (needsRunLock(target)) {
      runLock = acquireRunLock(defaultRunLock(), {
        runId: report.runId, target: isAdapter ? target : 'temple ' + mode, lane, startedAt: report.startedAt, directory
      })
      if (runLock.replaced) {
        log.note('Took over the run lock of run ' + runLock.replaced.runId + '. Its runner, pid ' + runLock.replaced.pid +
          ', is gone. Its profiles may still be in ' + runLock.replaced.directory)
      }
    }
    await mkdir(profiles)
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: sourceRoot })
    report.harnessCommit = (await git('rev-parse', 'HEAD')).stdout.trim()
    report.dirtySource = Boolean((await git('status', '--porcelain')).stdout.trim())

    if (isAdapter) {
      if (!hosted) report.artifact = await verifyAdapterArtifact()
      if (kukaiTezbox) writeFileSync(path.join(directory, 'variant-artifact.json'), await readFile(path.join(variantRoot, 'artifact.json')))
    }

    const extraRootFiles = isAdapter
      ? ['playwright.' + adapterFamily + '.config.ts']
      : mode === 'picker' ? ['playwright.picker.config.ts']
        : evidenceMode === bounded ? ['playwright.bounded-transfer.config.ts'] : []
    const prepared = await prepareWorkspace({ sourceRoot, lane, reportDirectory: directory, extraRootFiles })
    workspace = prepared.workspace
    temporaryDirectory = prepared.temporaryDirectory
    report.temporaryWorkspace = workspace
    report.sourceSha256 = prepared.sourceSha256

    if (!isAdapter) {
      const baseline: { wallet: Extract<RunReport['wallet'], { directory: string }> } =
        JSON.parse(await readFile(path.join(workspace, 'baseline.json'), 'utf8'))
      report.wallet = templeWallet = storePicker
        ? { name: 'Temple', distribution: 'store-installed', directory: '' }
        : baseline.wallet
    }

    await run('install', 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
    await run('installed graph', process.execPath, [
      'scripts/verify-installed.ts',
      lane,
      path.join(directory, 'installed-graph.json'),
      ...(mode === 'check' || storePicker ? [] : ['--browser'])
    ])
    if (!isAdapter && mode !== 'check' && mode !== 'wire' && !storePicker) await verifyTempleArtifact('wallet artifact', workspace)
    await run('build', 'npm', ['run', 'build'])

    if (!isAdapter && mode === 'check') {
      await run('deterministic checks', 'npm', ['test'])
      await run('bounded verification', 'npm', ['run', 'verify:publication'])
      await run('bounded adapter verification', 'npm', ['run', 'verify:adapters'])
      await run('bounded desktop wallet verdict verification', 'npm', ['run', 'verify:desktop'])
      report.status = 'harness-checks-passed'
      report.stage = 'check'
    } else if (!isAdapter && mode === 'wire') {
      // First-load wire bytes of this lane's build against its recorded budget. No wallet is involved.
      const saved = path.join(directory, 'wire.json')
      let budgetError: unknown
      try {
        await run('wire budget', process.execPath, ['scripts/wire-budget.ts', 'run', lane, saved])
      } catch (error) {
        budgetError = error
      }
      try { report.wire = JSON.parse(await readFile(saved, 'utf8')) } catch (error) { budgetError ??= error }
      // The saved result decides, whatever the child's exit code was.
      if (report.wire && report.wire.status !== 'within-budget') {
        throw new Error('Wire budget ' + report.wire.status.replace('-', ' ') + ': ' + report.wire.reasons.join('; '))
      }
      if (budgetError) throw budgetError
      report.status = 'harness-checks-passed'
      report.stage = 'wire'
    } else if (isAdapter) {
      report.appOrigin = await startServer('scripts/temple-preview.mjs', workspace)
      if (adapterWallet === 'kukai' && !hosted) report.walletOrigin = await startServer('scripts/kukai-serve.mjs', sourceRoot)
      try {
        sandboxAttempted = tezbox
        await run(mode, 'node_modules/.bin/playwright', ['test', '--config=playwright.' + adapterFamily + '.config.ts'])
      } catch (error) {
        report.workflowError = String(error)
      }
      report.attempts = await collectMeasurements(adapterWallet + '-')
      const { stats }: { stats: unknown } = JSON.parse(await readFile(path.join(directory, 'playwright.json'), 'utf8'))
      report.stats = stats
      const verdictURL = pathToFileURL(path.join(workspace, 'scripts', (desktopTezbox ? 'desktop-tezbox' : desktopWallet ? 'desktop' : adapter) + '-verdict.ts')).href
      if (desktopWallet && desktopTezbox && sandboxRun) {
        const module: typeof import('./desktop-tezbox-verdict.ts') = await import(verdictURL)
        report.transfer = module.desktopTezboxVerdict(desktopWallet, report.attempts, stats, sandboxRun, report.artifact)
      } else if (kukaiTezbox && sandboxRun) {
        const module: typeof import('./kukai-tezbox-verdict.ts') = await import(verdictURL)
        report.transfer = module.kukaiTezboxVerdict(report.attempts, stats, sandboxRun)
      } else if (hosted) {
        const module: typeof import('./kukai-hosted-verdict.ts') = await import(verdictURL)
        report.lifecycle = module.kukaiHostedVerdict(report.attempts, stats)
      } else if (adapterWallet === 'kukai') {
        const module: typeof import('./kukai-verdict.ts') = await import(verdictURL)
        report.lifecycle = module.kukaiVerdict(report.attempts, stats, repeats)
      } else if (desktopWallet) {
        const module: typeof import('./desktop-verdict.ts') = await import(verdictURL)
        report.lifecycle = module.desktopVerdict(desktopWallet, report.attempts, stats, repeats)
      } else {
        throw new Error('No verdict for adapter target ' + adapter)
      }
      if (adapterWallet && report.lifecycle && 'findings' in report.lifecycle) {
        report.summary = summarizeAttempts(adapterWallet, report.attempts, report.lifecycle.findings)
      }
      if (!hosted) {
        report.artifactAfter = await verifyAdapterArtifact()
        if (JSON.stringify(report.artifact) !== JSON.stringify(report.artifactAfter)) {
          throw new Error('Wallet artifact changed during run')
        }
      }
      report.status = report.workflowError ? 'failed' : (report.transfer ?? report.lifecycle)?.status ?? 'failed'
    } else {
      const playwrightArgs = mode === 'lifecycle'
        ? ['test']
        : ['test', '--config=playwright.' + (evidenceMode?.config ?? 'sandbox') + '.config.ts']
      report.stage = 'preview'
      report.appOrigin = await startServer('scripts/temple-preview.mjs', workspace)
      say('Preview: ' + report.appOrigin)
      let workflowError: unknown
      try {
        sandboxAttempted = sandboxRun !== undefined
        await run(mode, 'node_modules/.bin/playwright', playwrightArgs)
      } catch (error) {
        workflowError = error
        report.workflowError = String(error)
      }
      if (!interrupted) {
        try {
          const { stats }: { stats: { expected: number; unexpected: number; skipped: number; flaky: number } } =
            JSON.parse(await readFile(path.join(directory, 'playwright.json'), 'utf8'))
          report.stats = stats
          if (stats.expected !== repeats || stats.unexpected !== 0 || stats.skipped !== 0 || stats.flaky !== 0) {
            throw new Error('Expected all workflows to complete with zero failures, skips, or retries')
          }
        } catch (error) {
          report.statisticsError = String(error)
          if (!workflowError) workflowError = error
        }
      }
      if (mode === 'lifecycle' && !interrupted) {
        try {
          const attempts = await collectMeasurements('temple-')
          report.lifecycleAttempts = attempts
          const { templeLifecycleReport }: typeof import('./lifecycle-verdict.ts') =
            await import(pathToFileURL(path.join(workspace, 'scripts/lifecycle-verdict.ts')).href)
          const lifecycle = report.lifecycle = templeLifecycleReport(attempts, report.stats, templeWallet?.sha256, repeats)
          report.summary = summarizeAttempts('temple', attempts, lifecycle.findings)
          if (lifecycle.status === 'diagnostic-failed') {
            report.lifecycleEvidenceError = lifecycle.reasons.join('; ')
            if (!workflowError) workflowError = new Error(report.lifecycleEvidenceError)
          }
        } catch (error) {
          report.lifecycleEvidenceError = String(error)
          if (!workflowError) workflowError = error
        }
      }
      if (mode !== 'lifecycle' && !interrupted) {
        try {
          const artifacts = path.join(directory, 'artifacts')
          const entries = await readdir(artifacts, { withFileTypes: true })
          const candidates = entries.filter(entry => entry.isDirectory() && entry.name.startsWith(evidenceMode?.prefix ?? 'temple-sandbox-'))
          const [candidate] = candidates
          if (!candidate || candidates.length !== 1) throw new Error('Expected one network evidence directory')
          const evidence: unknown = JSON.parse(await readFile(path.join(artifacts, candidate.name, evidenceMode?.file ?? 'sandbox.json'), 'utf8'))
          let verdict
          if (evidenceMode?.key === 'shadownet') {
            const { shadownetVerdict }: typeof import('./shadownet-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts', evidenceMode.verdict)).href)
            report.shadownet = verdict = shadownetVerdict(evidence, templeWallet?.sha256)
          } else if (evidenceMode?.key === 'requests') {
            const { requestsVerdict }: typeof import('./requests-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts', evidenceMode.verdict)).href)
            report.requests = verdict = requestsVerdict(evidence)
          } else if (evidenceMode?.key === 'boundedTransfer') {
            const { boundedTransferVerdict }: typeof import('./bounded-transfer-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts', evidenceMode.verdict)).href)
            report.boundedTransfer = verdict = boundedTransferVerdict(evidence, templeWallet?.sha256)
          } else if (evidenceMode?.key === 'picker') {
            const { pickerVerdict }: typeof import('./picker-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts', evidenceMode.verdict)).href)
            report.picker = verdict = pickerVerdict(evidence)
          } else {
            if (mode !== 'network' && mode !== 'transfer') throw new Error('Unexpected sandbox mode: ' + mode)
            const { sandboxVerdict }: typeof import('./sandbox-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts/sandbox-verdict.ts')).href)
            report.sandbox = verdict = sandboxVerdict(evidence, mode, templeWallet?.sha256)
          }
          // One attempt, grouped and fingerprinted like a lifecycle run.
          if ('findings' in verdict) report.summary = summarizeAttempts('temple', [{ attempt: 0, workflow: verdict.workflow }], verdict.findings)
          if (verdict.workflow === 'failed' && !workflowError) throw new Error('Sandbox workflow failed')
        } catch (error) {
          report[`${evidenceMode?.key ?? 'sandbox'}EvidenceError`] = String(error)
          if (!workflowError) workflowError = error
        }
      }
      if (!interrupted && !storePicker) {
        await verifyTempleArtifact('wallet artifact after test', workspace)
      }
      if (workflowError) {
        report.stage = mode
        throw workflowError
      }
      report.stage = mode
      report.status = report.lifecycle?.status ?? report.shadownet?.status ?? report.requests?.status ??
        report.picker?.status ?? report.boundedTransfer?.status ?? report.sandbox?.status ?? 'failed'
      if (report.status !== 'workflow-passed') {
        complain(report.status + '. See the separate workflow and health results in ' + directory)
      }
    }
  } catch (error) {
    report.status = interrupted ? 'interrupted' : 'failed'
    report.error = String(error)
    complain(report.error)
  } finally {
    for (const server of servers.reverse()) {
      try {
        const { pid } = server.process
        if (pid !== undefined && server.process.exitCode === null && server.process.signalCode === null) {
          signalGroup(pid, 'SIGTERM')
          const timeout = setTimeout(() => signalGroup(pid, 'SIGKILL'), 5000)
          try { await server.closed } finally { clearTimeout(timeout) }
        } else {
          await server.closed
        }
      } catch (error) {
        report.serverCleanupError = String(error)
        report.status = 'failed'
      }
    }
    if (desktopWallet && workspace) {
      try {
        await promisify(execFile)(process.execPath, [path.join(workspace, 'scripts/desktop-cleanup.ts'), directory, profiles])
      } catch (error) {
        report.walletCleanupError = String(error)
        report.status = 'failed'
      }
    }
    if (sandboxAttempted && sandboxRun) {
      try {
        report.sandboxCleanup = await removeOwnedContainers(sandboxRun)
      } catch (error) {
        report.sandboxCleanupError = String(error)
        report.status = 'failed'
      }
    }
    if (workspace && mode !== 'check' && mode !== 'wire') {
      try {
        let executable: string
        if (storePicker) {
          executable = process.env.TEMPLE_STORE_CHROME!
        } else {
          const require = createRequire(path.join(workspace, 'package.json'))
          const { chromium }: typeof import('@playwright/test') = require('@playwright/test')
          executable = chromium.executablePath()
        }
        report.browserCleanup = await cleanupOwnedBrowsers(profiles, executable)
      } catch (error) {
        // If installation never completed no browser could have launched.
        if (!['install', undefined].includes(report.stage)) {
          report.browserCleanupError = String(error)
          report.status = 'failed'
        }
      }
    }
    for (const owned of [profiles, workspace]) {
      if (!owned) continue
      try {
        await rm(owned, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
      } catch (error) {
        report.cleanupError = String(error)
        report.status = 'failed'
      }
    }
    // The steps above stop what they know. Name anything else of this run that is still there.
    let left = runProcesses({ runId: report.runId, directory })
    for (let attempt = 0; left.length && attempt < 20; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100))
      left = runProcesses({ runId: report.runId, directory })
    }
    if (left.length) {
      report.survivingProcesses = left
      complain('Processes of this run are still running: ' + left.map(describeRunProcess).join('; '))
    }
    runLock?.release()
    report.endedAt = new Date().toISOString()
    report.durationMs = Date.now() - started
    report.host.loadAverage.end = hostLoad()
    process.exitCode = publishAdapterResult(report, interrupted, path.join(directory, 'result.json'))
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    // Name what blocks a clean pass here, so the operator need not open the report for it.
    const verdict = report.lifecycle ?? report.transfer ?? report.sandbox ?? report.shadownet ?? report.boundedTransfer
    for (const reason of report.status === 'workflow-passed' || !verdict || !('reasons' in verdict) ? [] : verdict.reasons) complain('  ' + reason)
    for (const line of report.summary ? describeSummary(report.summary) : []) say('  ' + line)
    say(report.status + ': ' + directory)
    log.close()
    process.stdout.off('error', ignoreClosedTerminal)
    process.stderr.off('error', ignoreClosedTerminal)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runWallet(process.argv.slice(2))
}
