import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'
import { preconditionPrefix } from '../e2e/chain/errors.ts'
import { intendedChanges, type IntendedChange, type LanePair } from '../e2e/chain/intended-changes.ts'
import { chainEvidenceSchema, chainVerdict, type ChainCaseStatus, type ChainEvidence } from './chain-verdict.ts'
import { isRemoteLane, laneVersions } from './consumer-workspace.ts'
import { loadRemoteSdkConfig } from './remote-sdk.ts'

// Compares the chain suite between lanes, case by case. Each case ends as identical, intended
// change (with the Taquito commits that explain it) or regression. A difference nobody declared
// is a regression. So is a declared change that did not happen, and a case that did not run blocks.
// A case can be red on every lane. Its failed checks and crashes are compared too, so a new
// failure inside a case that was already red is a regression and not "the same outcome".

export const diffLanes = ['stable', 'candidate', 'remote'] as const
export type DiffLane = (typeof diffLanes)[number]
export type LaneInput = { evidence: ChainEvidence; statuses: Map<string, ChainCaseStatus> }
export type CaseClass = 'identical' | 'intended change' | 'regression' | 'not run'
export type CaseLine = {
  id: string
  class: CaseClass
  blocks: boolean
  statuses: Partial<Record<DiffLane, ChainCaseStatus>>
  commits: string[]
  detail: string
}

function leaves(value: unknown, prefix = '', out = new Map<string, unknown>()) {
  if (value !== null && typeof value === 'object') {
    const entries = Array.isArray(value) ? value.map((item, index) => [String(index), item] as const) : Object.entries(value)
    if (!entries.length) out.set(prefix, Array.isArray(value) ? [] : {})
    for (const [key, item] of entries) leaves(item, prefix ? prefix + '.' + key : key, out)
  } else {
    out.set(prefix, value)
  }
  return out
}
function at(value: unknown, pathText: string): unknown {
  let current = value
  for (const key of pathText === '' ? [] : pathText.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}
const plain = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value)) as unknown
const short = (value: unknown) => {
  const text = value === undefined ? 'absent' : JSON.stringify(value)
  return text.length > 120 ? text.slice(0, 117) + '...' : text
}

// The checks of a case that failed on one lane, by name, and the class of the error when the case crashed.
// Details and messages hold values of one run, so they are not compared.
export function failuresOf(lane: LaneInput, id: string) {
  const result = lane.evidence.cases.find(item => item.id === id)
  const crashed = result?.status === 'error'
  return {
    failedChecks: [...new Set((result?.checks ?? []).filter(check => !check.ok).map(check => check.name))],
    crash: crashed ? (result.error ?? 'crashed').split(':')[0]! : undefined,
    crashText: crashed ? (result.error ?? 'crashed').slice(0, 160) : undefined,
    // The case could not bring about what it is about. It then says nothing about the SDK.
    preconditionNotMet: crashed && (result.error ?? '').startsWith(preconditionPrefix) ? (result.error ?? '').slice(preconditionPrefix.length, 300) : undefined
  }
}
const quoted = (names: readonly string[]) => names.slice(0, 3).map(name => '"' + name + '"').join(', ') + (names.length > 3 ? ' and ' + (names.length - 3) + ' more' : '')

// Differences between two observations, and the declared changes that explain them.
export function explainPair(id: string, pair: LanePair, older: unknown, newer: unknown, rules: readonly IntendedChange[]) {
  const before = leaves(older)
  const after = leaves(newer)
  const differing = [...new Set([...before.keys(), ...after.keys()])]
    .filter(key => !isDeepStrictEqual(before.get(key), after.get(key)) || before.has(key) !== after.has(key))
  const explained = new Set<string>()
  const commits = new Set<string>()
  const problems: string[] = []
  for (const rule of rules.filter(candidate => candidate.case === id && candidate.between === pair)) {
    const from = at(older, rule.path)
    const to = at(newer, rule.path)
    if (isDeepStrictEqual(plain(from), plain(rule.from)) && isDeepStrictEqual(plain(to), plain(rule.to))) {
      for (const key of differing) if (key === rule.path || key.startsWith(rule.path + '.') || rule.path === '') explained.add(key)
      for (const commit of rule.commits) commits.add(commit)
    } else if (isDeepStrictEqual(plain(from), plain(to))) {
      problems.push('declared change did not happen at ' + (rule.path || '(whole observation)') + ' (' + rule.commits.join(', ') + ')')
    } else {
      problems.push('declared change at ' + (rule.path || '(whole observation)') + ' has other values: ' + short(from) + ' -> ' + short(to))
    }
  }
  const unexplained = differing.filter(key => !explained.has(key))
  for (const key of unexplained.slice(0, 3)) problems.push(pair + ' ' + key + ': ' + short(before.get(key)) + ' -> ' + short(after.get(key)))
  if (unexplained.length > 3) problems.push((unexplained.length - 3) + ' more differences in ' + pair)
  return { differing: differing.length, commits: [...commits], problems }
}

export function diffChain(lanes: Partial<Record<DiffLane, LaneInput>>, options: {
  caseIds?: readonly string[]
  rules?: readonly IntendedChange[]
} = {}) {
  const ids = options.caseIds ?? chainCaseIds
  const rules = options.rules ?? intendedChanges
  const present = diffLanes.filter(lane => lanes[lane])
  const reasons: string[] = []
  for (const lane of diffLanes) if (!lanes[lane]) reasons.push('No evidence for lane ' + lane)
  const order = { passed: 0, failed: 1, error: 1, 'not-run': 2 } as const
  const lines: CaseLine[] = ids.map(id => {
    const statuses: CaseLine['statuses'] = {}
    for (const lane of present) statuses[lane] = lanes[lane]!.statuses.get(id) ?? 'not-run'
    const notRun = diffLanes.filter(lane => (statuses[lane] ?? 'not-run') === 'not-run')
    if (notRun.length) {
      return { id, class: 'not run', blocks: true, statuses, commits: [], detail: 'not run on ' + notRun.join(', ') }
    }
    const problems: string[] = []
    // A case whose precondition was not met on a lane did not test anything there. It blocks like a
    // case that did not run, and it is not compared: the result would not be a difference of the SDK.
    const unmet = diffLanes.filter(lane => failuresOf(lanes[lane]!, id).preconditionNotMet !== undefined)
    if (unmet.length) {
      return { id, class: 'not run', blocks: true, statuses, commits: [],
        detail: 'precondition not met on ' + unmet.join(', ') + ': ' + failuresOf(lanes[unmet[0]!]!, id).preconditionNotMet }
    }
    const commits = new Set<string>()
    let differing = 0
    for (const [older, newer] of [['stable', 'candidate'], ['candidate', 'remote']] as const) {
      const pair: LanePair = older + '-' + newer as LanePair
      const observation = (lane: DiffLane) => lanes[lane]!.evidence.cases.find(result => result.id === id)?.observation
      const result = explainPair(id, pair, observation(older), observation(newer), rules)
      differing += result.differing
      result.commits.forEach(commit => commits.add(commit))
      problems.push(...result.problems)
      // A case that passed on the older lane and fails on the newer one is a regression whatever was declared.
      if (order[statuses[older]!] < order[statuses[newer]!]) problems.push('passes on ' + older + ', ' + statuses[newer] + ' on ' + newer)
      else if (order[statuses[older]!] > order[statuses[newer]!] && !result.commits.length) {
        problems.push(statuses[older] + ' on ' + older + ', passes on ' + newer + ', and no declared change explains it')
      }
      // The same rules for each check and for a crash, so that a case which is red on both lanes
      // is compared by what fails in it. A new failure is a regression whatever was declared.
      const before = failuresOf(lanes[older]!, id)
      const after = failuresOf(lanes[newer]!, id)
      const started = after.failedChecks.filter(name => !before.failedChecks.includes(name))
      const stopped = before.failedChecks.filter(name => !after.failedChecks.includes(name))
      if (started.length) problems.push('fails on ' + newer + ' and not on ' + older + ': ' + quoted(started))
      if (after.crash && !before.crash) problems.push('crashes on ' + newer + ' and not on ' + older + ': ' + after.crashText)
      else if (after.crash && before.crash && after.crash !== before.crash) problems.push('crashes on ' + newer + ' in another way than on ' + older + ': ' + after.crashText)
      if (!result.commits.length) {
        if (stopped.length) problems.push('fails on ' + older + ' and not on ' + newer + ', and no declared change explains it: ' + quoted(stopped))
        if (before.crash && !after.crash) problems.push('crashes on ' + older + ' and not on ' + newer + ', and no declared change explains it: ' + before.crashText)
      }
    }
    const failing = diffLanes.filter(lane => statuses[lane] !== 'passed')
    const note = failing.length ? ' Fails on ' + failing.join(', ') + '.' : ''
    if (problems.length) return { id, class: 'regression', blocks: true, statuses, commits: [...commits], detail: problems.join('; ') + '.' + note }
    if (differing) {
      return { id, class: 'intended change', blocks: false, statuses, commits: [...commits], detail: 'explained by ' + [...commits].join(', ') + '.' + note }
    }
    return { id, class: 'identical', blocks: false, statuses, commits: [], detail: ('same outcome on every lane.' + note) }
  })
  const used = new Set(ids)
  for (const rule of rules) if (!used.has(rule.case)) reasons.push('A declared change names an unknown case: ' + rule.case)
  const count = (kind: CaseClass) => lines.filter(line => line.class === kind).length
  for (const line of lines.filter(item => item.blocks)) reasons.push(line.id + ': ' + line.class + ' (' + line.detail + ')')
  return {
    status: reasons.length ? 'blocked' as const : 'no-regression' as const,
    reasons,
    counts: { cases: lines.length, identical: count('identical'), intended: count('intended change'), regression: count('regression'), notRun: count('not run') },
    lines
  }
}
export type ChainDiff = ReturnType<typeof diffChain>

// Compares several runs of one lane. A case is repeatable when its status, its failed checks and
// its observation are the same in every run. The differential between lanes means little for a case that is not.
export function compareRepeats(runs: readonly LaneInput[], caseIds: readonly string[] = chainCaseIds) {
  const lines = caseIds.map(id => {
    const statuses = runs.map(run => run.statuses.get(id) ?? 'not-run')
    const observations = runs.map(run => run.evidence.cases.find(result => result.id === id)?.observation)
    const problems: string[] = []
    if (new Set(statuses).size > 1) problems.push('status ' + statuses.join(', '))
    const failures = runs.map(run => failuresOf(run, id))
    failures.forEach((failure, index) => {
      if (failure.preconditionNotMet !== undefined) problems.push('precondition not met in run ' + (index + 1) + ': ' + failure.preconditionNotMet)
    })
    observations.forEach((observation, index) => {
      if (index === 0) return
      const [first, current] = [failures[0]!, failures[index]!]
      const changed = [...current.failedChecks.filter(name => !first.failedChecks.includes(name)), ...first.failedChecks.filter(name => !current.failedChecks.includes(name))]
      if (changed.length) problems.push('run ' + (index + 1) + ' fails other checks than run 1: ' + quoted(changed))
      if (current.crash !== first.crash) problems.push('run ' + (index + 1) + ' ' + (current.crash ? 'crashes: ' + current.crashText : 'does not crash, run 1 does'))
      const result = explainPair(id, 'candidate-remote', observations[0], observation, [])
      if (result.differing) problems.push('run ' + (index + 1) + ' differs from run 1: ' + result.problems.join('; ').replace(/candidate-remote /g, ''))
    })
    return { id, repeatable: problems.length === 0, statuses, detail: problems.join('. ') }
  })
  const unstable = lines.filter(line => !line.repeatable).map(line => line.id)
  return { status: runs.length >= 2 && unstable.length === 0 ? 'repeatable' as const : 'not-repeatable' as const, runs: runs.length, unstable, lines }
}

export function renderDiff(diff: ChainDiff, lanes: Partial<Record<DiffLane, { directory: string; taquito: string; commit?: string }>>) {
  const out = ['# SDK chain differential', '']
  for (const lane of diffLanes) {
    const info = lanes[lane]
    out.push('- `' + lane + '`: ' + (info ? 'Taquito ' + info.taquito + (info.commit ? ' at ' + info.commit : '') + ', ' + info.directory : 'missing'))
  }
  out.push('', 'Result: **' + diff.status + '**. ' + diff.counts.cases + ' cases: ' + diff.counts.identical + ' identical, ' +
    diff.counts.intended + ' intended change, ' + diff.counts.regression + ' regression, ' + diff.counts.notRun + ' not run.', '')
  out.push('| Case | stable | candidate | remote | Outcome | Detail |', '| --- | --- | --- | --- | --- | --- |')
  for (const line of diff.lines) {
    out.push('| `' + line.id + '` | ' + diffLanes.map(lane => line.statuses[lane] ?? 'missing').join(' | ') + ' | ' +
      (line.blocks ? '**' + line.class + '**' : line.class) + ' | ' + line.detail.replace(/\|/g, '\\|') + ' |')
  }
  return out.join('\n') + '\n'
}

// Loads one lane's report. A partial run, a control run or a report for another lane is refused.
export function loadLane(directory: string, lane: DiffLane) {
  const result = JSON.parse(readFileSync(path.join(directory, 'result.json'), 'utf8')) as {
    suite?: string; lane?: string; sandboxRun?: string; only?: string; control?: unknown; taquito?: string; harnessCommit?: string; sourceSha256?: string
  }
  if (result.suite !== 'sdk-chain' || result.lane !== lane) throw new Error(directory + ' is not an sdk-chain report for lane ' + lane)
  if (result.only || result.control) throw new Error(directory + ' is a partial or control run and cannot be compared')
  const evidence = chainEvidenceSchema.parse(JSON.parse(readFileSync(path.join(directory, 'chain.json'), 'utf8')))
  const verdict = chainVerdict(evidence, {
    lane, sandboxRun: result.sandboxRun ?? '', taquito: laneVersions[lane].taquito,
    ...(isRemoteLane(lane) ? { commit: loadRemoteSdkConfig().taquito.commit } : {})
  })
  return {
    input: { evidence, statuses: new Map(verdict.cases.map(item => [item.id, item.status])) } satisfies LaneInput,
    info: { directory, taquito: laneVersions[lane].taquito, commit: evidence.installed['@taquito/taquito']?.commitHash },
    seed: evidence.seed, sourceSha256: result.sourceSha256
  }
}

// The differential of three report directories. Lanes that ran other inputs or another harness
// source cannot be compared, so either blocks.
export function diffReports(directories: Partial<Record<DiffLane, string>>, options: { caseIds?: readonly string[]; rules?: readonly IntendedChange[] } = {}) {
  const inputs: Partial<Record<DiffLane, LaneInput>> = {}
  const infos: Parameters<typeof renderDiff>[1] = {}
  const seeds = new Set<number>()
  const sources = new Set<string | undefined>()
  for (const lane of diffLanes) {
    const directory = directories[lane]
    if (!directory || !existsSync(directory)) continue
    const loaded = loadLane(directory, lane)
    inputs[lane] = loaded.input
    infos[lane] = loaded.info
    seeds.add(loaded.seed)
    sources.add(loaded.sourceSha256)
  }
  const diff = diffChain(inputs, options)
  if (seeds.size > 1) { diff.reasons.push('The lanes ran with different seeds'); diff.status = 'blocked' }
  if (sources.size > 1) { diff.reasons.push('The lanes ran different harness sources'); diff.status = 'blocked' }
  return { diff, infos }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--repeat') {
    const lane = args[1] as DiffLane
    if (!(diffLanes as readonly string[]).includes(lane) || args.length < 4) throw new Error('Use --repeat <lane> <report> <report> [<report> ...]')
    const loaded = args.slice(2).map(directory => loadLane(directory, lane))
    const repeats = compareRepeats(loaded.map(item => item.input))
    if (new Set(loaded.map(item => item.sourceSha256)).size > 1) { repeats.status = 'not-repeatable'; console.log('The runs come from different harness sources') }
    console.log(lane + ': ' + repeats.runs + ' runs, ' + (repeats.lines.length - repeats.unstable.length) + ' of ' + repeats.lines.length + ' cases repeatable: ' + repeats.status)
    for (const line of repeats.lines.filter(item => !item.repeatable)) console.log('NOT REPEATABLE ' + line.id + ': ' + line.detail)
    process.exit(repeats.status === 'repeatable' ? 0 : 1)
  }
  const directories: Partial<Record<DiffLane, string>> = {}
  let out: string | undefined
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!.replace(/^--/, '')
    const value = args[index + 1]
    if (!value) throw new Error('Missing value for --' + flag)
    if (flag === 'out') out = value
    else if ((diffLanes as readonly string[]).includes(flag)) directories[flag as DiffLane] = value
    else throw new Error('Use --stable <report> --candidate <report> --remote <report> [--out <directory>]')
  }
  const { diff, infos } = diffReports(directories)
  const text = renderDiff(diff, infos)
  if (out) {
    mkdirSync(out, { recursive: true })
    writeFileSync(path.join(out, 'chain-diff.md'), text)
    writeFileSync(path.join(out, 'chain-diff.json'), JSON.stringify({ ...diff, lanes: infos }, null, 2) + '\n')
  }
  console.log(text)
  for (const reason of diff.reasons) console.log('BLOCKS: ' + reason)
  process.exitCode = diff.status === 'no-regression' ? 0 : 1
}
