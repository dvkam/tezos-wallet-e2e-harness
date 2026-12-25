import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { chainCaseIds } from '../e2e/chain/case-ids.ts'
import { intendedChanges, type IntendedChange, type LanePair } from '../e2e/chain/intended-changes.ts'
import { chainEvidenceSchema, chainVerdict, type ChainCaseStatus, type ChainEvidence } from './chain-verdict.ts'
import { isRemoteLane, laneVersions } from './consumer-workspace.ts'
import { loadRemoteSdkConfig } from './remote-sdk.ts'

// Compares the chain suite between lanes, case by case. Each case ends as identical, intended
// change (with the Taquito commits that explain it) or regression. A difference nobody declared
// is a regression. So is a declared change that did not happen, and a case that did not run blocks.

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

// Compares several runs of one lane. A case is repeatable when its status and its observation
// are the same in every run. The differential between lanes means little for a case that is not.
export function compareRepeats(runs: readonly LaneInput[], caseIds: readonly string[] = chainCaseIds) {
  const lines = caseIds.map(id => {
    const statuses = runs.map(run => run.statuses.get(id) ?? 'not-run')
    const observations = runs.map(run => run.evidence.cases.find(result => result.id === id)?.observation)
    const problems: string[] = []
    if (new Set(statuses).size > 1) problems.push('status ' + statuses.join(', '))
    observations.forEach((observation, index) => {
      if (index === 0) return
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
  const diff = diffChain(inputs)
  if (seeds.size > 1) { diff.reasons.push('The lanes ran with different seeds'); diff.status = 'blocked' }
  if (sources.size > 1) { diff.reasons.push('The lanes ran different harness sources'); diff.status = 'blocked' }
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
