// Runs the Beacon patch checks against the packages of one lane.
//   node scripts/run-beacon.ts acquire                      build or verify the pinned remote packages
//   node scripts/run-beacon.ts regression --lane <lane>     install the lane, run every check, judge
// Options for regression: --only <id,id> runs a subset (the verdict is then incomplete),
// --no-mutations skips the mutation controls of the remote lane (also incomplete).
// SIGINT, SIGTERM and SIGHUP end a run with status `interrupted`: check processes and peers are
// killed, relays closed, both temporary directories removed, exit code 1.
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogue } from '../e2e/beacon/catalogue.ts'
import { mutations, type Mutation } from '../e2e/beacon/mutations.ts'
import { runChecks, stopChecks, type CheckResult } from '../e2e/beacon/run-checks.ts'
import {
  acquireRemotePackages, beaconLanes, compareWithConsumerPin, installLane, isBeaconLane, loadRemotePin, type BeaconLane
} from '../e2e/beacon/support/lanes.ts'
import { beaconExitCode, beaconVerdict, knownToFail, type BeaconMutationResult } from './beacon-verdict.ts'
import { ensureDiskSpace } from './disk-space.mjs'
import { loadRemoteSdkConfig } from './remote-sdk.ts'

const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

export function parseBeaconArgs(argv: readonly string[]) {
  const [mode, ...rest] = argv
  if (mode === 'acquire' && rest.length === 0) return { mode: 'acquire' as const }
  if (mode !== 'regression') throw new Error('Use: run-beacon.ts acquire | regression --lane stable|candidate|remote|historical [--only id,id] [--no-mutations]')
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

export async function runBeacon(argv: readonly string[]) {
  process.chdir(sourceRoot)
  const args = parseBeaconArgs(argv)
  const pin = loadRemotePin()
  if (args.mode === 'acquire') {
    console.log(await acquireRemotePackages(pin, line => console.log(line)))
    return 0
  }
  const { lane } = args
  const report = await runReported('beacon-regression-' + lane, { suite: 'beacon-regression', lane, beaconVersion: beaconLanes[lane] }, async ({ directory, workRoot, signal, report, save }) => {
    await ensureDiskSpace([workRoot, directory])
    const provenanceProblems: string[] = []
    if (lane === 'remote') {
      const consumer = loadRemoteSdkConfig().beacon
      const agreement = compareWithConsumerPin(pin, consumer)
      report.remote = { repo: pin.repo, branch: pin.branch, commit: pin.commit, baseTag: pin.baseTag, consumerLaneCommit: consumer.commit, sameCommitAsConsumerLane: agreement.sameCommit }
      if (agreement.sameCommit) provenanceProblems.push(...agreement.problems)
      else console.log('Note: ' + agreement.problems.join('; '))
    }
    const installed = await installLane(lane, workRoot, signal)
    report.installed = { packages: installed.packages, manifestSha256: installed.manifestSha256, lockSha256: installed.lockSha256, beacon: installed.beacon }
    await save()
    const log = (result: CheckResult) => console.log(result.status.padEnd(14) + ' ' + result.id + ' (' + result.durationMs + ' ms) ' + result.detail +
      (result.peerErrors?.length ? ' | uncaught in a peer: ' + result.peerErrors.join(' | ') : ''))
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
    const verdict = beaconVerdict({
      lane, specs: catalogue, results,
      ...(mutationResults ? { mutations: mutationResults } : {}),
      expectedMutations: mutations,
      provenanceProblems,
      developmentOptions: [...(args.only ? ['--only'] : []), ...(args.noMutations ? ['--no-mutations'] : [])]
    })
    // What the peers tried to reach outside this machine, by number of checks. Refused, and listed so it is seen.
    const refusedHosts: Record<string, number> = {}
    for (const result of results) for (const host of result.refusedHosts ?? []) refusedHosts[host] = (refusedHosts[host] ?? 0) + 1
    Object.assign(report, { reasons: verdict.reasons, knownFailures: verdict.knownFailures, counts: verdict.counts, mutants: verdict.mutants, refusedHosts, checks: verdict.checks })
    return verdict.status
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
