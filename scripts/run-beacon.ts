// Runs the Beacon patch checks against the packages of one lane.
//   node scripts/run-beacon.ts acquire                      build or verify the pinned remote packages
//   node scripts/run-beacon.ts regression --lane <lane>     install the lane, run every check, judge
// Options for regression: --only <id,id> runs a subset (the verdict is then incomplete),
// --no-mutations skips the mutation controls of the remote lane (also incomplete).
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogue } from '../e2e/beacon/catalogue.ts'
import { mutations, type Mutation } from '../e2e/beacon/mutations.ts'
import { runChecks, type CheckResult } from '../e2e/beacon/run-checks.ts'
import {
  acquireRemotePackages, beaconLanes, compareWithConsumerPin, installLane, isBeaconLane, loadRemotePin, type BeaconLane
} from '../e2e/beacon/support/lanes.ts'
import { beaconVerdict, type BeaconMutationResult } from './beacon-verdict.ts'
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

/** Apply each mutation to a private copy of the lane directory and run the checks it must fail. */
async function runMutations(laneDirectory: string, selected: readonly Mutation[], workRoot: string, log: (line: string) => void): Promise<BeaconMutationResult[]> {
  const queue = [...selected]
  const results: BeaconMutationResult[] = []
  // Two mutants at a time, one check each: several checks measure seconds on the relay's clock.
  const workers = Array.from({ length: Math.min(2, queue.length) }, async (_unused, worker) => {
    const copy = path.join(workRoot, 'mutant-' + worker)
    await cp(laneDirectory, copy, { recursive: true })
    for (;;) {
      const mutation = queue.shift()
      if (!mutation) return
      const file = path.join(copy, 'node_modules', mutation.package, mutation.file)
      const original = await readFile(file, 'utf8')
      const found = original.split(mutation.find).length - 1
      if (found !== (mutation.count ?? 1)) {
        results.push({ id: mutation.id, applied: false, detail: mutation.package + '/' + mutation.file + ' contains the expected text ' + found + ' times, not ' + (mutation.count ?? 1), kills: [] })
        log('stale          mutation ' + mutation.id)
        continue
      }
      await writeFile(file, original.replaceAll(mutation.find, mutation.replace))
      try {
        const outcome = await runChecks({ lanes: { dapp: copy, wallet: copy }, ids: mutation.kills, concurrency: 1 })
        results.push({ id: mutation.id, applied: true, kills: outcome.map(result => ({ id: result.id, status: result.status })) })
        log((outcome.every(result => result.status === 'fail') ? 'killed' : 'SURVIVED').padEnd(14) + ' mutation ' + mutation.id + ': ' + outcome.map(result => result.id + ' ' + result.status).join(', '))
      } finally {
        await writeFile(file, original)
      }
    }
  })
  await Promise.all(workers)
  return selected.map(mutation => results.find(result => result.id === mutation.id)!)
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
  await mkdir('reports', { recursive: true })
  const directory = await mkdtemp(path.resolve('reports', 'beacon-regression-' + lane + '-'))
  console.log('Report directory: ' + directory)
  const started = Date.now()
  const git = (...gitArgs: string[]) => { try { return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return undefined } }
  const report: Record<string, unknown> = {
    status: 'running',
    suite: 'beacon-regression',
    lane,
    beaconVersion: beaconLanes[lane],
    node: process.version,
    os: { type: os.type(), release: os.release(), architecture: os.arch() },
    harnessCommit: git('rev-parse', 'HEAD'),
    dirtySource: git('status', '--porcelain') !== ''
  }
  const save = () => writeFile(path.join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n')
  await save()
  const workRoot = await mkdtemp(path.join(os.tmpdir(), 'beacon-suite-'))
  let exitCode = 1
  try {
    await ensureDiskSpace([workRoot, directory])
    const provenanceProblems: string[] = []
    if (lane === 'remote') {
      const consumer = loadRemoteSdkConfig().beacon
      const agreement = compareWithConsumerPin(pin, consumer)
      report.remote = { repo: pin.repo, branch: pin.branch, commit: pin.commit, baseTag: pin.baseTag, consumerLaneCommit: consumer.commit, sameCommitAsConsumerLane: agreement.sameCommit }
      if (agreement.sameCommit) provenanceProblems.push(...agreement.problems)
      else console.log('Note: ' + agreement.problems.join('; '))
    }
    const installed = await installLane(lane, workRoot)
    report.installed = { packages: installed.packages, manifestSha256: installed.manifestSha256, lockSha256: installed.lockSha256, beacon: installed.beacon }
    await save()
    const log = (result: CheckResult) => console.log(result.status.padEnd(14) + ' ' + result.id + ' (' + result.durationMs + ' ms) ' + result.detail)
    const lanes = { dapp: installed.directory, wallet: installed.directory }
    const results = await runChecks({ lanes, ...(args.only ? { ids: args.only } : {}), onResult: log })
    await writeFile(path.join(directory, 'checks.json'), JSON.stringify(results, null, 2) + '\n')
    let mutationResults: BeaconMutationResult[] | undefined
    if (lane === 'remote' && !args.noMutations) {
      const selected = mutations.filter(mutation => !args.only || mutation.kills.some(id => args.only!.includes(id)))
      mutationResults = await runMutations(installed.directory, selected, workRoot, line => console.log(line))
      await writeFile(path.join(directory, 'mutations.json'), JSON.stringify(mutationResults, null, 2) + '\n')
    }
    const verdict = beaconVerdict({
      lane, specs: catalogue, results,
      ...(mutationResults ? { mutations: mutationResults } : {}),
      expectedMutations: mutations,
      provenanceProblems
    })
    Object.assign(report, {
      status: verdict.status, reasons: verdict.reasons, knownFailures: verdict.knownFailures, counts: verdict.counts, mutants: verdict.mutants,
      checks: verdict.checks, durationMs: Date.now() - started
    })
    exitCode = verdict.status === 'beacon-checks-as-expected' || verdict.status === 'beacon-known-failures' ? 0 : 1
  } catch (error) {
    Object.assign(report, { status: 'failed', error: error instanceof Error ? error.message : String(error), durationMs: Date.now() - started })
  } finally {
    await rm(workRoot, { recursive: true, force: true }).catch(error => { report.workspaceCleanupError = String(error) })
    await save()
  }
  console.log(JSON.stringify({ status: report.status, lane, counts: report.counts, mutants: report.mutants, reasons: report.reasons, knownFailures: report.knownFailures, error: report.error }, null, 2))
  return exitCode
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await runBeacon(process.argv.slice(2)))
}
