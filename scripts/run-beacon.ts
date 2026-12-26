// Runs the Beacon patch checks against the packages of one lane.
//   node scripts/run-beacon.ts acquire                      build or verify the pinned remote packages
//   node scripts/run-beacon.ts regression --lane <lane>     install the lane, run every check, judge
//   node scripts/run-beacon.ts interop --dapp <lane> --wallet <lane> [--upgrade-from <lane>]
//                                                            pair a dApp of one lane with a wallet of another
//   node scripts/run-beacon.ts public-smoke                 one pairing and signature over the public Matrix relays
// Options for regression: --only <id,id> runs a subset (the verdict is then incomplete),
// --no-mutations skips the mutation controls of the remote lane (also incomplete).
// SIGINT, SIGTERM and SIGHUP end a run with status `interrupted`: check processes and peers are
// killed, relays closed, both temporary directories removed, exit code 1.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogue } from '../e2e/beacon/catalogue.ts'
import { mutations, type Mutation } from '../e2e/beacon/mutations.ts'
import { interopSpecs } from '../e2e/beacon/checks/interop.ts'
import { interopScenarioIds, runChecks, runInterop, runPublicSmoke, stopChecks, type CheckResult } from '../e2e/beacon/run-checks.ts'
import {
  acquireRemotePackages, beaconLanes, compareWithConsumerPin, installLane, isBeaconLane, loadRemotePin, type BeaconLane
} from '../e2e/beacon/support/lanes.ts'
import { beaconExitCode, beaconInteropVerdict, beaconVerdict, knownToFail, type BeaconMutationResult, type InteropLanes } from './beacon-verdict.ts'
import { ensureDiskSpace } from './disk-space.mjs'
import { loadRemoteSdkConfig } from './remote-sdk.ts'
import { acquireRunLock, defaultRunLock } from './run-mutex.ts'

const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

export function parseBeaconArgs(argv: readonly string[]) {
  const [mode, ...rest] = argv
  if (mode === 'acquire' && rest.length === 0) return { mode: 'acquire' as const }
  if (mode === 'public-smoke' && rest.length === 0) return { mode: 'public-smoke' as const }
  if (mode === 'interop') {
    const lanes: Partial<Record<'--dapp' | '--wallet' | '--upgrade-from', BeaconLane>> = {}
    let only: string[] | undefined
    for (let index = 0; index < rest.length; index += 2) {
      const [option, value] = [rest[index], rest[index + 1]]
      if ((option === '--dapp' || option === '--wallet' || option === '--upgrade-from') && value && isBeaconLane(value)) lanes[option] = value
      else if (option === '--only' && value) only = value.split(',')
      else throw new Error('Unknown or incomplete option: ' + option)
    }
    if (!lanes['--dapp'] || !lanes['--wallet']) throw new Error('Use --dapp <lane> --wallet <lane> [--upgrade-from <lane>]')
    const unknown = (only ?? []).filter(id => !interopScenarioIds.includes(id))
    if (unknown.length) throw new Error('Unknown scenario: ' + unknown.join(', '))
    return { mode: 'interop' as const, dapp: lanes['--dapp'], wallet: lanes['--wallet'], upgradeFrom: lanes['--upgrade-from'], only }
  }
  if (mode !== 'regression') throw new Error('Use: run-beacon.ts acquire | regression --lane stable|candidate|remote|historical [--only id,id] [--no-mutations] | interop --dapp <lane> --wallet <lane> [--upgrade-from <lane>] | public-smoke')
  let lane: BeaconLane | undefined
  let only: string[] | undefined
  let noMutations = false
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index]
    if (argument === '--lane' && rest[index + 1] && isBeaconLane(rest[index + 1]!)) lane = rest[++index] as BeaconLane
    else if (argument === '--only' && rest[index + 1]) only = rest[++index]!.split(',')
    else if (argument === '--no-mutations') noMutations = true
    else throw new Error('Unknown or incomplete option: ' + argument)
  }
  if (!lane) throw new Error('Use --lane stable|candidate|remote|historical')
  const unknown = (only ?? []).filter(id => !catalogue.some(entry => entry.id === id))
  if (unknown.length) throw new Error('Unknown check: ' + unknown.join(', '))
  return { mode: 'regression' as const, lane, only, noMutations }
}

/** The edited text, or why the edit no longer applies: the text to change must occur exactly `count` times. */
export function applyMutation(source: string, mutation: Pick<Mutation, 'find' | 'replace' | 'count'>, label: string): { applied: true; text: string } | { applied: false; detail: string } {
  const found = source.split(mutation.find).length - 1
  if (found !== (mutation.count ?? 1)) return { applied: false, detail: label + ' contains the expected text ' + found + ' times, not ' + (mutation.count ?? 1) }
  return { applied: true, text: source.replaceAll(mutation.find, mutation.replace) }
}

/** Run `action` with the file edited, and put the original back whatever happens. */
export async function withMutatedFile<T>(file: string, mutation: Pick<Mutation, 'find' | 'replace' | 'count'>, label: string, action: () => Promise<T>) {
  const original = await readFile(file, 'utf8')
  const edit = applyMutation(original, mutation, label)
  if (!edit.applied) return edit
  await writeFile(file, edit.text)
  try {
    return { applied: true as const, value: await action() }
  } finally {
    await writeFile(file, original)
  }
}

/**
 * Apply each mutation to a private copy of the lane directory and run the checks it must fail.
 * Checks in `known` fail without any edit, so they are not run: they cannot show a kill.
 */
async function runMutations(laneDirectory: string, selected: readonly Mutation[], known: ReadonlySet<string>, workRoot: string, log: (line: string) => void): Promise<BeaconMutationResult[]> {
  const queue = [...selected]
  const results: BeaconMutationResult[] = []
  // Two mutants at a time, one check each: several checks measure seconds on the relay's clock.
  const workers = Array.from({ length: Math.min(2, queue.length) }, async (_unused, worker) => {
    const copy = path.join(workRoot, 'mutant-' + worker)
    await cp(laneDirectory, copy, { recursive: true })
    for (;;) {
      const mutation = queue.shift()
      if (!mutation) return
      const ids = mutation.kills.map(kill => kill.id).filter(id => !known.has(id))
      const outcome = await withMutatedFile(path.join(copy, 'node_modules', mutation.package, mutation.file), mutation, mutation.package + '/' + mutation.file,
        () => ids.length ? runChecks({ lanes: { dapp: copy, wallet: copy }, ids, concurrency: 1 }) : Promise.resolve([]))
      if (!outcome.applied) {
        results.push({ id: mutation.id, applied: false, detail: outcome.detail, kills: [] })
        log('stale          mutation ' + mutation.id)
        continue
      }
      results.push({ id: mutation.id, applied: true, kills: outcome.value.map(({ id, status, detail, peerErrors }) => ({ id, status, detail, ...(peerErrors ? { peerErrors } : {}) })) })
      log('mutation       ' + mutation.id + ': ' + (outcome.value.map(result => result.id + ' ' + result.status + ' (' + result.detail.slice(0, 160) + ')' +
        (result.peerErrors?.length ? ' | uncaught in a peer: ' + result.peerErrors.join(' | ') : '')).join(', ') || 'only known failures, not run'))
    }
  })
  await Promise.all(workers)
  return selected.map(mutation => results.find(result => result.id === mutation.id)!)
}

/** The commit of the harness and whether its tracked or new files differ from it. A linked node_modules does not count. */
export function sourceState(git: (...args: string[]) => string | undefined) {
  const changes = (git('status', '--porcelain') ?? '').split('\n').filter(line => line.trim() !== '' && !/^\?\? node_modules\/?$/.test(line))
  return { harnessCommit: git('rev-parse', 'HEAD'), dirtySource: changes.length > 0 }
}

/**
 * Run one mode with a report directory and a work directory. The body returns the status. An
 * interruption stops everything the checks started, removes the scratch files and exits 1.
 */
export async function runReported(prefix: string, fields: Record<string, unknown>,
  body: (context: { directory: string; workRoot: string; signal: AbortSignal; report: Record<string, unknown>; save: () => Promise<void> }) => Promise<string>) {
  await mkdir('reports', { recursive: true })
  const directory = await mkdtemp(path.resolve('reports', prefix + '-'))
  console.log('Report directory: ' + directory)
  const started = Date.now()
  const git = (...gitArgs: string[]) => { try { return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return undefined } }
  const report: Record<string, unknown> = {
    status: 'running', ...fields,
    node: process.version,
    os: { type: os.type(), release: os.release(), architecture: os.arch() },
    ...sourceState(git)
  }
  let interrupted: string | undefined
  const save = () => {
    if (interrupted) Object.assign(report, { status: 'interrupted', signal: interrupted })
    return writeFile(path.join(directory, 'result.json'), JSON.stringify({ ...report, durationMs: Date.now() - started }, null, 2) + '\n')
  }
  await save()
  const workRoot = await mkdtemp(path.join(os.tmpdir(), 'beacon-suite-'))
  const controller = new AbortController()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  const onSignal = (signal: string) => {
    if (interrupted) return
    interrupted = signal
    controller.abort()
    void (async () => {
      await stopChecks().catch(() => undefined)
      await rm(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
      await save().catch(() => undefined)
      console.log(JSON.stringify({ status: 'interrupted', signal }))
      // A copy that was under way may have written once more; nothing can run between this and the exit.
      try { rmSync(workRoot, { recursive: true, force: true }) } catch { /* reported by the control, not here */ }
      process.exit(1)
    })()
  }
  for (const signal of signals) process.on(signal, onSignal)
  try {
    report.status = await body({ directory, workRoot, signal: controller.signal, report, save })
  } catch (error) {
    Object.assign(report, { status: 'failed', error: error instanceof Error ? error.message : String(error) })
  }
  // The signal handler finishes the report and exits; nothing here may overtake it.
  if (interrupted) await new Promise(() => undefined)
  await rm(workRoot, { recursive: true, force: true }).catch(error => { report.workspaceCleanupError = String(error) })
  await save()
  for (const signal of signals) process.off(signal, onSignal)
  return report
}

const describe = (result: CheckResult) => result.status.padEnd(14) + ' ' + result.id + ' (' + result.durationMs + ' ms) ' + result.detail +
  (result.peerErrors?.length ? ' | uncaught in a peer: ' + result.peerErrors.join(' | ') : '')
/** Hosts outside this machine that peers tried to reach, by number of checks. Refused, and listed so it is seen. */
function refusedByHost(results: readonly CheckResult[]) {
  const refusedHosts: Record<string, number> = {}
  for (const result of results) for (const host of result.refusedHosts ?? []) refusedHosts[host] = (refusedHosts[host] ?? 0) + 1
  return refusedHosts
}

/** Judge the results of one pairing: the status, and what the report says about it. Results go to the verdict whole. */
export function interopOutcome(lanes: InteropLanes, results: readonly CheckResult[], developmentOptions: readonly string[] = []) {
  const verdict = beaconInteropVerdict({ lanes, specs: interopSpecs, results, developmentOptions })
  return { status: verdict.status, report: { reasons: verdict.reasons, sameAsRelease: verdict.sameAsRelease, counts: verdict.counts, refusedHosts: refusedByHost(results), scenarios: verdict.scenarios } }
}

/**
 * Judge the results of one regression run. `pinAgreement` compares this suite's pin of the
 * remote packages with the consumer lane's: when both name the same commit, any difference
 * makes the run incomplete.
 */
export function regressionOutcome(input: { lane: BeaconLane; results: readonly CheckResult[]; mutationResults: readonly BeaconMutationResult[] | undefined; pinAgreement: { sameCommit: boolean; problems: readonly string[] } | undefined; developmentOptions?: readonly string[] }) {
  const verdict = beaconVerdict({
    lane: input.lane, specs: catalogue, results: input.results,
    ...(input.mutationResults ? { mutations: input.mutationResults } : {}),
    expectedMutations: mutations,
    provenanceProblems: input.pinAgreement?.sameCommit ? input.pinAgreement.problems : [],
    developmentOptions: input.developmentOptions ?? []
  })
  return { status: verdict.status, report: { reasons: verdict.reasons, knownFailures: verdict.knownFailures, counts: verdict.counts, mutants: verdict.mutants, refusedHosts: refusedByHost(input.results), checks: verdict.checks } }
}

async function runInteropPair(args: { dapp: BeaconLane; wallet: BeaconLane; upgradeFrom?: BeaconLane; only?: string[] }) {
  const lanes = { dapp: args.dapp, wallet: args.wallet, ...(args.upgradeFrom ? { upgradeFrom: args.upgradeFrom } : {}) }
  const report = await runReported('beacon-interop-' + args.dapp + '-dapp-' + args.wallet + '-wallet', { suite: 'beacon-interop', dapp: args.dapp, wallet: args.wallet, upgradeFrom: args.upgradeFrom ?? null }, async ({ directory, workRoot, signal, report, save }) => {
    await ensureDiskSpace([workRoot, directory])
    const installed = new Map<BeaconLane, Awaited<ReturnType<typeof installLane>>>()
    for (const lane of new Set([args.dapp, args.wallet, ...(args.upgradeFrom ? [args.upgradeFrom] : [])])) installed.set(lane, await installLane(lane, workRoot, signal))
    report.installed = Object.fromEntries([...installed].map(([lane, entry]) => [lane, { lockSha256: entry.lockSha256, beacon: entry.beacon }]))
    await save()
    const results = await runInterop({
      lanes: { dapp: installed.get(args.dapp)!.directory, wallet: installed.get(args.wallet)!.directory, ...(args.upgradeFrom ? { previous: installed.get(args.upgradeFrom)!.directory } : {}) },
      ...(args.only ? { ids: args.only } : {}),
      onResult: result => console.log(describe(result))
    })
    await writeFile(path.join(directory, 'scenarios.json'), JSON.stringify(results, null, 2) + '\n')
    const outcome = interopOutcome(lanes, results, args.only ? ['--only'] : [])
    Object.assign(report, outcome.report)
    return outcome.status
  })
  const exitCode = beaconExitCode(String(report.status))
  console.log(JSON.stringify({ status: report.status, ...lanes, counts: report.counts, reasons: report.reasons, sameAsRelease: report.sameAsRelease, refusedHosts: report.refusedHosts, error: report.error }, null, 2))
  console.log(report.status + ', exit ' + exitCode)
  return exitCode
}

export async function runBeacon(argv: readonly string[]) {
  process.chdir(sourceRoot)
  const args = parseBeaconArgs(argv)
  const pin = loadRemotePin()
  if (args.mode === 'acquire') {
    console.log(await acquireRemotePackages(pin, line => console.log(line)))
    return 0
  }
  if (args.mode === 'interop') return runInteropPair(args)
  if (args.mode === 'public-smoke') {
    const report = await runReported('beacon-public-smoke', { suite: 'beacon-public-smoke', lane: 'remote', commit: pin.commit }, async ({ directory, workRoot, signal, report }) => {
      // The peers use the public relays that wallet runs pair over. The run ID in their environment
      // names them as processes of this run if the runner dies.
      const runId = randomUUID()
      process.env.WALLET_RUN_ID = runId
      const lock = acquireRunLock(defaultRunLock(), { runId, target: 'beacon public-smoke', lane: 'remote', startedAt: new Date().toISOString(), directory })
      // An interrupted run exits after its peers are stopped and never returns here.
      process.once('exit', lock.release)
      try {
        const installed = await installLane('remote', workRoot, signal)
        const result = await runPublicSmoke(installed.directory)
        report.result = result
        return result.status === 'pass' && !result.peerErrors?.length ? 'beacon-public-smoke-passed' : 'beacon-public-smoke-failed'
      } finally {
        if (!signal.aborted) {
          process.off('exit', lock.release)
          lock.release()
        }
      }
    })
    const result = report.result as CheckResult | undefined
    const exitCode = beaconExitCode(String(report.status))
    console.log(JSON.stringify({ status: report.status, detail: result?.detail, observed: result?.observed, peerErrors: result?.peerErrors, durationMs: result?.durationMs, error: report.error }, null, 2))
    console.log(report.status + ', exit ' + exitCode)
    return exitCode
  }
  const { lane } = args
  const report = await runReported('beacon-regression-' + lane, { suite: 'beacon-regression', lane, beaconVersion: beaconLanes[lane] }, async ({ directory, workRoot, signal, report, save }) => {
    await ensureDiskSpace([workRoot, directory])
    let pinAgreement: ReturnType<typeof compareWithConsumerPin> | undefined
    if (lane === 'remote') {
      const consumer = loadRemoteSdkConfig().beacon
      pinAgreement = compareWithConsumerPin(pin, consumer)
      report.remote = { repo: pin.repo, branch: pin.branch, commit: pin.commit, baseTag: pin.baseTag, consumerLaneCommit: consumer.commit, sameCommitAsConsumerLane: pinAgreement.sameCommit }
      if (!pinAgreement.sameCommit) console.log('Note: ' + pinAgreement.problems.join('; '))
    }
    const installed = await installLane(lane, workRoot, signal)
    report.installed = { packages: installed.packages, manifestSha256: installed.manifestSha256, lockSha256: installed.lockSha256, beacon: installed.beacon }
    await save()
    const log = (result: CheckResult) => console.log(describe(result))
    const lanes = { dapp: installed.directory, wallet: installed.directory }
    const results = await runChecks({ lanes, ...(args.only ? { ids: args.only } : {}), onResult: log })
    await writeFile(path.join(directory, 'checks.json'), JSON.stringify(results, null, 2) + '\n')
    let mutationResults: BeaconMutationResult[] | undefined
    if (lane === 'remote' && !args.noMutations) {
      const selected = mutations.filter(mutation => !args.only || mutation.kills.some(kill => args.only!.includes(kill.id)))
      const known = new Set(knownToFail(catalogue))
      mutationResults = await runMutations(installed.directory, selected, known, workRoot, line => console.log(line))
      await writeFile(path.join(directory, 'mutations.json'), JSON.stringify(mutationResults, null, 2) + '\n')
    }
    const outcome = regressionOutcome({
      lane, results, mutationResults, pinAgreement,
      developmentOptions: [...(args.only ? ['--only'] : []), ...(args.noMutations ? ['--no-mutations'] : [])]
    })
    Object.assign(report, outcome.report)
    return outcome.status
  })
  const exitCode = beaconExitCode(String(report.status))
  console.log(JSON.stringify({
    status: report.status, lane, counts: report.counts, mutants: report.mutants, reasons: report.reasons, knownFailures: report.knownFailures,
    refusedHosts: report.refusedHosts, error: report.error
  }, null, 2))
  const known = Array.isArray(report.knownFailures) ? report.knownFailures.length : 0
  console.log(report.status + ', exit ' + exitCode + (known ? ': ' + known + ' known failure' + (known === 1 ? '' : 's') + ', listed above' : ''))
  return exitCode
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await runBeacon(process.argv.slice(2)))
}
