import { execFile, fork, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync, renameSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import { parseRunArgs, prepareWorkspace, sha256 } from './consumer-workspace.ts'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import type { RunReport, RunStatus } from './run-report.ts'

const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
process.chdir(sourceRoot)
const { mode, lane } = parseRunArgs(process.argv.slice(2))
const sandboxRun = mode === 'network' || mode === 'transfer' || mode === 'shadownet-control' ? randomUUID() : undefined
let workspace: string | undefined
let temporaryDirectory: string | undefined
let wallet: Extract<RunReport['wallet'], { directory: string }>
let sandboxAttempted = false
const repeats = mode === 'lifecycle' ? 3 : 1
const bounded = { config: 'bounded-transfer', prefix: 'temple-bounded-transfer-', file: 'bounded-transfer.json', verdict: 'bounded-transfer-verdict.ts', key: 'boundedTransfer' } as const
const storePicker = mode === 'picker' && Boolean(process.env.TEMPLE_STORE_CHROME)
// Every non-lifecycle mode writes one evidence file that its own verdict checks.
const evidenceModes = {
  'shadownet-control': bounded,
  'shadownet-transfer': bounded,
  'shadownet-network': { config: 'shadownet', prefix: 'temple-shadownet-', file: 'shadownet.json', verdict: 'shadownet-verdict.ts', key: 'shadownet' },
  requests: { config: 'requests', prefix: 'temple-requests-', file: 'requests.json', verdict: 'requests-verdict.ts', key: 'requests' },
  picker: { config: 'picker', prefix: 'temple-picker-', file: 'picker.json', verdict: 'picker-verdict.ts', key: 'picker' }
} as const
const evidenceMode = mode === 'shadownet-network' || mode === 'requests' || mode === 'picker' || mode === 'shadownet-control' || mode === 'shadownet-transfer'
  ? evidenceModes[mode] : undefined
const playwrightArgs = mode === 'lifecycle' ? ['test'] : ['test', '--config=playwright.' + (evidenceMode?.config ?? 'sandbox') + '.config.ts']

await mkdir('reports', { recursive: true })
const directory = await mkdtemp(path.resolve('reports', 'temple-' + mode + '-'))
const profiles = path.join(directory, 'profiles')
const report: RunReport = { status: 'running' as RunStatus, stage: 'install', scope: 'Temple ' + mode, lane, node: process.version, os: { type: os.type(), release: os.release(), architecture: os.arch() } }
if (sandboxRun) report.sandboxRun = sandboxRun
console.log('Report directory: ' + directory)

let child: ChildProcess | undefined
let previewProcess: ChildProcess | undefined
let previewClosed: Promise<void> | undefined
let interrupted = false
function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}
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

async function startPreview() {
  const preview = previewProcess = fork('scripts/temple-preview.mjs', [], {
    detached: true,
    cwd: workspace,
    env: { ...process.env, TMPDIR: temporaryDirectory },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc']
  })
  previewClosed = new Promise(resolve => preview.once('close', () => resolve()))
  const origin = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Preview did not start within 15 seconds')), 15_000)
    preview.once('message', message => {
      clearTimeout(timer)
      if (typeof message === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(message)) resolve(message)
      else reject(new Error('Preview did not report a loopback address'))
    })
    preview.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    preview.once('close', code => {
      clearTimeout(timer)
      reject(new Error('Preview exited before it was ready (' + code + ')'))
    })
  })
  return origin
}

async function stopPreview() {
  if (!previewProcess?.pid) return
  const pid = previewProcess.pid
  if (previewProcess.exitCode === null && previewProcess.signalCode === null) {
    signalGroup(pid, 'SIGTERM')
    const timeout = setTimeout(() => signalGroup(pid, 'SIGKILL'), 5000)
    try { await previewClosed }
    finally { clearTimeout(timeout) }
  } else {
    await previewClosed
  }
}

async function run(stage: string, command: string, args: string[]) {
  if (interrupted) throw new Error('Run interrupted')
  report.stage = stage
  writeFileSync(path.join(directory, 'progress.json.tmp'), JSON.stringify(report, null, 2) + '\n')
  renameSync(path.join(directory, 'progress.json.tmp'), path.join(directory, 'progress.json'))
  await new Promise<void>((resolve, reject) => {
    const sandboxEnv = sandboxRun ? { TEMPLE_SANDBOX_RUN_ID: sandboxRun } : {}
    const workflowEnv = {
      TMPDIR: temporaryDirectory,
      TEMPLE_REPORT_DIR: directory,
      TEMPLE_SOURCE_ROOT: sourceRoot,
      TEMPLE_PROFILE_ROOT: profiles,
      TEMPLE_REPEATS: String(repeats),
      TEMPLE_PICKER: mode === 'picker' ? 'default' : 'custom',
      TEMPLE_SANDBOX_MODE: mode,
      TEMPLE_APP_ORIGIN: report.appOrigin ?? '',
      TEMPLE_EXTENSION_DIR: storePicker ? '' : path.resolve(sourceRoot, wallet.directory)
    }
    child = spawn(command, args, {
      detached: true,
      cwd: workspace,
      stdio: 'inherit',
      env: { ...process.env, ...sandboxEnv, ...workflowEnv }
    })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      child = undefined
      if (code === 0 && !interrupted) resolve()
      else reject(new Error(stage + ' failed (' + (signal ?? code) + ')'))
    })
  })
}

async function verifyArtifact(stage: string, workspace: string) {
  for (const name of ['baseline.json', 'scripts/temple_artifact.py']) {
    const original = await readFile(path.join(sourceRoot, name))
    const selected = await readFile(path.join(workspace, name))
    if (sha256(original) !== sha256(selected)) throw new Error('Artifact verification input changed: ' + name)
  }
  await run(stage, 'python3', [path.join(sourceRoot, 'scripts/temple_artifact.py')])
}

try {
  await mkdir(profiles)
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: sourceRoot })
  report.harnessCommit = (await git('rev-parse', 'HEAD')).stdout.trim()
  report.dirtySource = Boolean((await git('status', '--porcelain')).stdout.trim())
  const extraRootFiles = mode === 'picker' ? ['playwright.picker.config.ts']
    : evidenceMode === bounded ? ['playwright.bounded-transfer.config.ts'] : []
  const prepared = await prepareWorkspace({ sourceRoot, lane, reportDirectory: directory, extraRootFiles })
  workspace = prepared.workspace
  temporaryDirectory = prepared.temporaryDirectory
  report.temporaryWorkspace = workspace
  report.sourceSha256 = prepared.sourceSha256
  const baseline: { wallet: typeof wallet } = JSON.parse(await readFile(path.join(workspace, 'baseline.json'), 'utf8'))
  report.wallet = wallet = storePicker ? { name: 'Temple', distribution: 'store-installed', directory: '' } : baseline.wallet
  await run('install', 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
  await run('installed graph', process.execPath, ['scripts/verify-installed.ts', lane, path.join(directory, 'installed-graph.json'), ...(mode === 'check' || storePicker ? [] : ['--browser'])])
  if (mode !== 'check' && !storePicker) await verifyArtifact('wallet artifact', workspace)
  await run('build', 'npm', ['run', 'build'])
  if (mode === 'check') {
    await run('deterministic checks', 'npm', ['test'])
    await run('bounded verification', 'npm', ['run', 'verify:publication'])
    await run('bounded adapter verification', 'npm', ['run', 'verify:adapters'])
    await run('bounded Umami verdict verification', 'npm', ['run', 'verify:umami'])
    report.status = 'harness-checks-passed'
    report.stage = 'check'
  } else {
    report.stage = 'preview'
    report.appOrigin = await startPreview()
    console.log('Preview: ' + report.appOrigin)
    let workflowError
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
        const artifacts = path.join(directory, 'artifacts')
        const entries = await readdir(artifacts, { withFileTypes: true })
        const attempts: unknown[] = []
        for (const entry of entries.filter(entry => entry.isDirectory() && entry.name.startsWith('temple-'))) {
          attempts.push(JSON.parse(await readFile(path.join(artifacts, entry.name, 'measurement.json'), 'utf8')))
        }
        report.lifecycleAttempts = attempts
        const { templeLifecycleReport }: typeof import('./lifecycle-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts/lifecycle-verdict.ts')).href)
        const lifecycle = report.lifecycle = templeLifecycleReport(attempts, report.stats, wallet?.sha256)
        if ('evidenceError' in lifecycle) {
          report.lifecycleEvidenceError = lifecycle.evidenceError
          if (!workflowError) workflowError = new Error(lifecycle.evidenceError)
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
          report.shadownet = verdict = shadownetVerdict(evidence)
        } else if (evidenceMode?.key === 'requests') {
          const { requestsVerdict }: typeof import('./requests-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts', evidenceMode.verdict)).href)
          report.requests = verdict = requestsVerdict(evidence)
        } else if (evidenceMode?.key === 'boundedTransfer') {
          const { boundedTransferVerdict }: typeof import('./bounded-transfer-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts', evidenceMode.verdict)).href)
          report.boundedTransfer = verdict = boundedTransferVerdict(evidence)
        } else if (evidenceMode?.key === 'picker') {
          const { pickerVerdict }: typeof import('./picker-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts', evidenceMode.verdict)).href)
          report.picker = verdict = pickerVerdict(evidence)
        } else {
          if (mode !== 'network' && mode !== 'transfer') throw new Error('Unexpected sandbox mode: ' + mode)
          const { sandboxVerdict }: typeof import('./sandbox-verdict.ts') = await import(pathToFileURL(path.join(workspace, 'scripts/sandbox-verdict.ts')).href)
          report.sandbox = verdict = sandboxVerdict(evidence, mode)
        }
        if (verdict.workflow === 'failed' && !workflowError) throw new Error('Sandbox workflow failed')
      } catch (error) {
        report[`${evidenceMode?.key ?? 'sandbox'}EvidenceError`] = String(error)
        if (!workflowError) workflowError = error
      }
    }
    if (!interrupted && !storePicker) {
      await verifyArtifact('wallet artifact after test', workspace)
    }
    if (workflowError) {
      report.stage = mode
      throw workflowError
    }
    report.stage = mode
    report.status = report.lifecycle?.status ?? report.shadownet?.status ?? report.requests?.status ??
      report.picker?.status ?? report.boundedTransfer?.status ?? report.sandbox?.status ?? 'failed'
    if (report.status !== 'workflow-passed') {
      console.error(report.status + '. See the separate workflow and health results in ' + directory)
      process.exitCode = 1
    }
  }
} catch (error) {
  report.status = interrupted ? 'interrupted' : 'failed'
  report.error = String(error)
  console.error(report.error)
  process.exitCode = 1
} finally {
  try {
    await stopPreview()
  } catch (error) {
    report.previewCleanupError = String(error)
    console.error('Preview cleanup failed: ' + report.previewCleanupError)
    report.status = 'failed'
    process.exitCode = 1
  }
  if (sandboxAttempted && sandboxRun) {
    try {
      const docker = (...args: string[]) => promisify(execFile)('docker', args, { timeout: 10_000 })
      const { stdout } = await docker('ps', '-aq', '--filter', 'label=tezos-wallet-e2e.run=' + sandboxRun)
      const ids = stdout.trim().split(/\s+/).filter(Boolean)
      if (ids.length) await docker('rm', '-f', ...ids)
    } catch (error) {
      report.cleanupError = String(error)
      console.error('Sandbox cleanup failed: ' + report.cleanupError)
      report.status = 'failed'
      process.exitCode = 1
    }
  }
  try {
    await rm(profiles, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  } catch (error) {
    report.profileCleanupError = String(error)
    console.error('Profile cleanup failed: ' + report.profileCleanupError)
    report.status = 'failed'
    process.exitCode = 1
  }
  if (workspace) {
    try { await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
    catch (error) {
      report.workspaceCleanupError = String(error)
      report.status = 'failed'
      process.exitCode = 1
    }
  }
  if (interrupted) {
    report.status = 'interrupted'
    process.exitCode = 1
  }
  writeFileSync(path.join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n')
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
}
