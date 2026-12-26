// Turns Beacon check results into one verdict per lane. An outcome is recorded with its reason,
// and only that reason satisfies it: a check that fails for another reason than recorded is a
// regression on the remote lane and drift on a released lane. A check that threw, lost a peer
// or left no result has status `error`; that is never an expected outcome, never kills a mutant
// and makes the run incomplete.
export type BeaconCheckStatus = 'pass' | 'fail' | 'not-applicable' | 'timeout' | 'error'
export type BeaconLaneName = 'stable' | 'candidate' | 'remote' | 'historical'

/** One problem a failing check reports: its exact text, or a pattern where a number varies. */
export type BeaconProblem = string | RegExp
/**
 * What one lane does on one check. A failure lists the problems the check reports, in order.
 * "Not applicable" quotes the check's reason. A timeout is recorded only where not finishing is
 * the behaviour of that version, with the reason.
 */
export type BeaconOutcome = (
  | { status: 'pass' }
  | { status: 'fail'; problems: readonly BeaconProblem[] }
  | { status: 'not-applicable'; detail: string }
  | { status: 'timeout'; reason: string }
) & {
  /**
   * Uncaught errors that this version is known to leave in a peer during the check, each as
   * "<peer>: <error>". The check must show exactly these, however often each occurs. On the
   * remote lane this needs a known failure record.
   */
  uncaught?: readonly BeaconProblem[]
}

/**
 * `knownFailure` records a defect of the pinned remote build with the upstream pull request
 * that fixes it: a check that fails, or a check that passes while a peer has an uncaught error.
 * The check must show exactly what is recorded. Once it passes cleanly, the run is red until
 * the record is removed, so a record cannot outlive its defect.
 */
export type BeaconCheckSpec = {
  id: string
  outcomes: Record<BeaconLaneName, BeaconOutcome>
  knownFailure?: { pull: string; note: string }
}
export type BeaconCheckResult = {
  id: string
  status: BeaconCheckStatus
  detail: string
  /** Uncaught errors and unhandled rejections in a dApp or wallet process during the check. */
  peerErrors?: readonly string[]
}
/** `uncaught` names errors that the edit itself leaves uncaught in a peer. Any other is unexpected. */
export type BeaconKill = { id: string; problems: readonly BeaconProblem[]; uncaught?: readonly BeaconProblem[] }
export type BeaconMutationSpec = { id: string; kills: readonly BeaconKill[] }
export type BeaconMutationResult = {
  id: string
  /** False when the text to change was not found the expected number of times. */
  applied: boolean
  detail?: string
  kills: { id: string; status: BeaconCheckStatus; detail: string; peerErrors?: readonly string[] }[]
}
export type BeaconVerdictStatus =
  | 'beacon-checks-as-expected'
  | 'beacon-known-failures'
  | 'beacon-regression'
  | 'beacon-controls-failed'
  | 'beacon-expectation-drift'
  | 'beacon-incomplete'

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether a check's detail is exactly these problems, in this order, joined as the checks join them. */
export function matchesProblems(detail: string, problems: readonly BeaconProblem[]) {
  if (problems.length === 0) return false
  const source = problems.map(problem => typeof problem === 'string' ? escape(problem) : '(?:' + problem.source + ')').join('; ')
  return new RegExp('^' + source + '$').test(detail)
}

/**
 * Compare the uncaught errors of a check's peers with those recorded for it. An error counts
 * once however often it occurred: how many requests fail while a relay is down depends on timing.
 */
export function compareUncaught(observed: readonly string[], recorded: readonly BeaconProblem[]) {
  const matches = (line: string, problem: BeaconProblem) => typeof problem === 'string' ? line === problem : new RegExp('^(?:' + problem.source + ')$').test(line)
  const lines = [...new Set(observed)]
  return {
    unexpected: lines.filter(line => !recorded.some(problem => matches(line, problem))),
    missing: recorded.filter(problem => !lines.some(line => matches(line, problem))).map(problem => typeof problem === 'string' ? problem : String(problem))
  }
}

/** Whether a result is the recorded outcome, reason included. */
export function matchesOutcome(result: Pick<BeaconCheckResult, 'status' | 'detail'>, outcome: BeaconOutcome) {
  if (result.status !== outcome.status) return false
  if (outcome.status === 'fail') return matchesProblems(result.detail, outcome.problems)
  if (outcome.status === 'not-applicable') return result.detail === outcome.detail
  return true
}

/** The checks that the pinned remote build is on record as failing. No mutant can be told apart by them. */
export const knownToFail = (specs: readonly BeaconCheckSpec[]) => specs.filter(spec => spec.knownFailure && spec.outcomes.remote.status === 'fail').map(spec => spec.id)

/** Only a run that came out as recorded exits 0. Known failures are listed, never hidden. */
export const beaconExitCode = (status: string) =>
  ['beacon-checks-as-expected', 'beacon-known-failures', 'beacon-interop-passed', 'beacon-public-smoke-passed'].includes(status) ? 0 : 1

const short = (text: string) => text.length > 300 ? text.slice(0, 300) + '...' : text

const developmentReasons = (options: readonly string[] = []) => options.map(option => 'Run with ' + option + ', which is for development only')

export function beaconVerdict(input: {
  lane: BeaconLaneName
  specs: readonly BeaconCheckSpec[]
  results: readonly BeaconCheckResult[]
  /** Required for the remote lane; released lanes have none. */
  mutations?: readonly BeaconMutationResult[]
  expectedMutations?: readonly BeaconMutationSpec[]
  /** Problems with where the packages came from, such as bytes that differ from another pin. */
  provenanceProblems?: readonly string[]
  /** Options that leave part of a run out. Such a run is never a result, whatever it selected. */
  developmentOptions?: readonly string[]
}) {
  const incomplete = [...(input.provenanceProblems ?? []), ...developmentReasons(input.developmentOptions)]
  const regressions: string[] = []
  const drift: string[] = []
  const controls: string[] = []
  const knownFailures: { id: string; pull: string; note: string; detail: string }[] = []
  const withoutControl: string[] = []
  // A check that fails without any edit cannot show a kill. One that passes with a known uncaught error still can.
  const known = new Set(knownToFail(input.specs))

  for (const spec of input.specs) {
    const remote = spec.outcomes.remote
    const clean = remote.status === 'pass' && !remote.uncaught?.length
    const defect = remote.status === 'fail' || (remote.status === 'pass' && Boolean(remote.uncaught?.length))
    if (spec.knownFailure ? !defect : !clean) {
      incomplete.push(spec.id + ': the remote lane must be expected to pass without an uncaught error, or carry a known failure record for what it shows instead')
    }
    for (const [lane, outcome] of Object.entries(spec.outcomes)) {
      if (outcome.status === 'fail' && outcome.problems.length === 0) incomplete.push(spec.id + ': the recorded failure on ' + lane + ' names no problem')
      if (outcome.status === 'not-applicable' && outcome.detail.length < 20) incomplete.push(spec.id + ': "not applicable" on ' + lane + ' has no reason')
      if (outcome.status === 'timeout' && outcome.reason.length < 20) incomplete.push(spec.id + ': the recorded timeout on ' + lane + ' has no reason')
    }
  }

  const byId = new Map<string, BeaconCheckResult[]>()
  for (const result of input.results) byId.set(result.id, [...(byId.get(result.id) ?? []), result])
  for (const id of byId.keys()) if (!input.specs.some(spec => spec.id === id)) incomplete.push('Result for unknown check ' + id)
  const rows = input.specs.map(spec => {
    const found = byId.get(spec.id) ?? []
    const outcome = spec.outcomes[input.lane]
    if (found.length !== 1) {
      incomplete.push(found.length === 0 ? 'No result for ' + spec.id : found.length + ' results for ' + spec.id)
      return { id: spec.id, expected: outcome.status, observed: undefined, asExpected: false }
    }
    const result = found[0]!
    const unexpected = input.lane === 'remote' ? regressions : drift
    const asExpected = matchesOutcome(result, outcome)
    const uncaught = compareUncaught(result.peerErrors ?? [], outcome.uncaught ?? [])
    const knownOnRemote = input.lane === 'remote' ? spec.knownFailure : undefined
    if (result.status === 'error') incomplete.push(spec.id + ' did not produce a result: ' + short(result.detail))
    else if (knownOnRemote && result.status === 'pass' && !result.peerErrors?.length) {
      drift.push(spec.id + ' passes now: remove its known failure record (' + knownOnRemote.pull + ')')
    } else if (asExpected) {
      if (knownOnRemote && uncaught.unexpected.length === 0 && uncaught.missing.length === 0) {
        const shown = outcome.status === 'fail' ? result.detail : 'uncaught in a peer: ' + [...new Set(result.peerErrors)].join(' | ')
        knownFailures.push({ id: spec.id, pull: knownOnRemote.pull, note: knownOnRemote.note, detail: short(shown) })
      }
    } else if (result.status === outcome.status) {
      unexpected.push(spec.id + ': ' + result.status + ' for another reason than recorded (' + short(result.detail) + ')')
    } else {
      unexpected.push(spec.id + ': expected ' + outcome.status + ', observed ' + result.status + ' (' + short(result.detail) + ')')
    }
    // An uncaught error in a dApp or wallet process is a finding, whatever the check concluded.
    // Where one is on record it must occur, and no other.
    for (const error of uncaught.unexpected) unexpected.push(spec.id + ': uncaught error in a peer (' + short(error) + ')')
    const cleanPass = knownOnRemote && result.status === 'pass' && !result.peerErrors?.length
    if (result.status !== 'error' && !cleanPass) for (const error of uncaught.missing) unexpected.push(spec.id + ': the uncaught error on record did not occur (' + short(error) + ')')
    return { id: spec.id, expected: outcome.status, observed: result.status, asExpected: asExpected && uncaught.unexpected.length === 0 && uncaught.missing.length === 0 }
  })

  let killed = 0
  if (input.lane === 'remote') {
    const expectedMutations = input.expectedMutations ?? []
    if (!input.mutations) incomplete.push('Mutation controls were not run')
    else {
      for (const expected of expectedMutations) {
        const found = input.mutations.filter(mutation => mutation.id === expected.id)
        if (found.length !== 1) { incomplete.push('Mutation control ' + expected.id + ' has ' + found.length + ' results'); continue }
        const mutation = found[0]!
        if (!mutation.applied) { controls.push('Mutation ' + mutation.id + ' is stale: ' + (mutation.detail ?? 'the text to change was not found')); continue }
        let every = true
        let judged = 0
        for (const kill of expected.kills) {
          // A check that fails without the edit cannot show that the edit is noticed.
          if (known.has(kill.id)) { withoutControl.push(kill.id + ': ' + mutation.id + ' proves nothing while the known failure record stands'); continue }
          judged++
          const results = mutation.kills.filter(entry => entry.id === kill.id)
          if (results.length !== 1) { incomplete.push('Mutation ' + mutation.id + ' has ' + results.length + ' results for ' + kill.id); every = false; continue }
          const result = results[0]!
          if (result.status === 'error') {
            incomplete.push('Mutation ' + mutation.id + ': ' + kill.id + ' did not produce a result: ' + short(result.detail))
            every = false
          } else if (result.status !== 'fail') {
            controls.push('Mutation ' + mutation.id + ' survived ' + kill.id + ' (' + result.status + ')')
            every = false
          } else if (!matchesProblems(result.detail, kill.problems)) {
            controls.push('Mutation ' + mutation.id + ' made ' + kill.id + ' fail for another reason than its control names (' + short(result.detail) + ')')
            every = false
          }
          // An uncaught error on record for the unedited build may occur here too.
          const onRecord = input.specs.find(spec => spec.id === kill.id)?.outcomes.remote.uncaught ?? []
          for (const error of compareUncaught(result.peerErrors ?? [], [...onRecord, ...(kill.uncaught ?? [])]).unexpected) {
            controls.push('Mutation ' + mutation.id + ': ' + kill.id + ' left an uncaught error in a peer that its control does not name (' + short(error) + ')')
            every = false
          }
          for (const error of compareUncaught(result.peerErrors ?? [], kill.uncaught ?? []).missing) {
            controls.push('Mutation ' + mutation.id + ': ' + kill.id + ' did not leave the uncaught error its control names (' + short(error) + ')')
            every = false
          }
        }
        if (every && judged > 0) killed++
      }
      for (const mutation of input.mutations) {
        if (!expectedMutations.some(expected => expected.id === mutation.id)) incomplete.push('Result for unknown mutation ' + mutation.id)
      }
      // Every check the remote lane must pass needs a mutant that makes it fail. A known failure
      // cannot have one; it is listed instead of being counted as controlled.
      for (const spec of input.specs) {
        if (known.has(spec.id)) {
          if (!withoutControl.some(line => line.startsWith(spec.id + ':'))) withoutControl.push(spec.id + ': no control while the known failure record stands')
        } else if (!expectedMutations.some(expected => expected.kills.some(kill => kill.id === spec.id))) controls.push('No mutation control targets ' + spec.id)
      }
    }
  } else if (input.mutations?.length) incomplete.push('Mutation controls belong to the remote lane only')

  const status: BeaconVerdictStatus = incomplete.length ? 'beacon-incomplete'
    : regressions.length ? 'beacon-regression'
      : controls.length ? 'beacon-controls-failed'
        : drift.length ? 'beacon-expectation-drift'
          : knownFailures.length ? 'beacon-known-failures'
            : 'beacon-checks-as-expected'
  const count = (status: BeaconCheckStatus) => input.results.filter(result => result.status === status).length
  return {
    status,
    lane: input.lane,
    reasons: [...incomplete, ...regressions, ...controls, ...drift],
    /** Checks the pinned remote build fails as recorded. Listed in every result; they never count as passed. */
    knownFailures,
    counts: { checks: input.specs.length, pass: count('pass'), fail: count('fail'), timeout: count('timeout'), notApplicable: count('not-applicable'), error: count('error') },
    mutants: input.mutations ? { total: input.mutations.length, killed, withoutControl } : undefined,
    checks: rows
  }
}

export type InteropLanes = { dapp: BeaconLaneName; wallet: BeaconLaneName; upgradeFrom?: BeaconLaneName }
/** What a scenario needs: a wallet lane with a WalletConnect transport, or an older installation for one side. */
export type InteropNeed = 'walletconnect-wallet' | 'older-dapp' | 'older-wallet'
export type InteropSpec = {
  id: string
  needs?: InteropNeed
  /**
   * A failure that released versions show: the side whose version decides it, the lanes that
   * show it on that side, and the problems the scenario then reports.
   */
  failsOnRelease?: { side: 'dapp' | 'wallet'; lanes: readonly BeaconLaneName[]; problems: readonly BeaconProblem[]; note: string }
  /**
   * An error that released versions leave unhandled in a peer during the scenario: the side
   * whose version decides it, the lanes that show it on that side, and each error as
   * "<peer>: <error>", matched in full. With such a lane the error must occur.
   */
  uncaughtOnRelease?: { side: 'dapp' | 'wallet'; lanes: readonly BeaconLaneName[]; errors: readonly BeaconProblem[]; note: string }
}
/** What a scenario says when it does not apply. The verdict accepts only this text, and only where the lanes say so. */
export const interopNotApplicable: Readonly<Record<InteropNeed, string>> = {
  'walletconnect-wallet': 'The wallet lane has no WalletConnect transport in beacon-wallet',
  'older-dapp': 'No older dApp installation was given with --upgrade-from, or it is the dApp lane already in use',
  'older-wallet': 'No older wallet installation was given with --upgrade-from, or it is the wallet lane already in use'
}
/** beacon-wallet has a WalletConnect transport from 4.9.0-ecad on. */
const walletConnectWalletLanes: readonly BeaconLaneName[] = ['candidate', 'remote']

/** What a scenario must do for this pairing, decided from the lane names alone. */
export function interopExpected(spec: InteropSpec, lanes: InteropLanes): BeaconOutcome {
  const applies = spec.needs === undefined ? true
    : spec.needs === 'walletconnect-wallet' ? walletConnectWalletLanes.includes(lanes.wallet)
      : spec.needs === 'older-dapp' ? lanes.upgradeFrom !== undefined && lanes.upgradeFrom !== lanes.dapp
        : lanes.upgradeFrom !== undefined && lanes.upgradeFrom !== lanes.wallet
  if (!applies) return { status: 'not-applicable', detail: interopNotApplicable[spec.needs!] }
  const uncaught = spec.uncaughtOnRelease?.lanes.includes(lanes[spec.uncaughtOnRelease.side]) ? { uncaught: spec.uncaughtOnRelease.errors } : {}
  if (spec.failsOnRelease?.lanes.includes(lanes[spec.failsOnRelease.side])) return { status: 'fail', problems: spec.failsOnRelease.problems, ...uncaught }
  return { status: 'pass', ...uncaught }
}

/**
 * One pairing of a dApp lane with a wallet lane. Every scenario must do what the lane names
 * call for: pass, fail exactly as recorded for the lane on the side that decides it, or be not
 * applicable for the recorded reason. A recorded failure that passes, or a recorded uncaught
 * error that does not occur, is drift in every pairing, so a run with a release on both sides
 * verifies the record for that release.
 */
export function beaconInteropVerdict(input: { lanes: InteropLanes; specs: readonly InteropSpec[]; results: readonly BeaconCheckResult[]; developmentOptions?: readonly string[] }) {
  const incomplete = developmentReasons(input.developmentOptions)
  const failures: string[] = []
  const drift: string[] = []
  const sameAsRelease: { id: string; note: string; detail: string }[] = []
  for (const spec of input.specs) {
    if (input.specs.filter(other => other.id === spec.id).length !== 1) incomplete.push('Scenario ' + spec.id + ' is listed more than once')
    if (spec.failsOnRelease && (spec.failsOnRelease.problems.length === 0 || spec.failsOnRelease.lanes.length === 0 || spec.failsOnRelease.note.length < 40)) {
      incomplete.push(spec.id + ': the record of its failure on a release names no lane, no problem or no reason')
    }
    if (spec.uncaughtOnRelease && (spec.uncaughtOnRelease.errors.length === 0 || spec.uncaughtOnRelease.lanes.length === 0 || spec.uncaughtOnRelease.note.length < 40)) {
      incomplete.push(spec.id + ': the record of an uncaught error on a release names no lane, no error or no reason')
    }
    // On the remote lane an uncaught error is a finding. Only a release can be on record with one.
    if (spec.uncaughtOnRelease?.lanes.includes('remote')) incomplete.push(spec.id + ': an uncaught error cannot be recorded for the remote lane')
  }
  for (const result of input.results) if (!input.specs.some(spec => spec.id === result.id)) incomplete.push('Result for unknown scenario ' + result.id)
  const who = (spec: InteropSpec) => input.lanes[spec.failsOnRelease!.side] + (spec.failsOnRelease!.side === 'dapp' ? ' dApp' : ' wallet')
  const rows = input.specs.map(spec => {
    const expected = interopExpected(spec, input.lanes)
    const found = input.results.filter(result => result.id === spec.id)
    if (found.length !== 1) {
      incomplete.push(found.length === 0 ? 'No result for ' + spec.id : found.length + ' results for ' + spec.id)
      return { id: spec.id, expected: expected.status, observed: undefined, asExpected: false }
    }
    const result = found[0]!
    const asExpected = matchesOutcome(result, expected)
    const observed = result.status + ' (' + short(result.detail) + ')'
    if (result.status === 'error') incomplete.push(spec.id + ' did not produce a result: ' + short(result.detail))
    else if (asExpected) {
      if (expected.status === 'fail') sameAsRelease.push({ id: spec.id, note: spec.failsOnRelease!.note, detail: short(result.detail) })
    } else if (expected.status === 'fail' && result.status === 'pass') {
      drift.push(spec.id + ' passes with a ' + who(spec) + ': its record of a failure on that lane is out of date')
    } else if (expected.status === 'fail' && result.status === 'fail') {
      failures.push(spec.id + ': fails for another reason than recorded for a ' + who(spec) + ' (' + short(result.detail) + ')')
    } else if (expected.status === 'not-applicable') {
      failures.push(spec.id + ': these lanes cannot run it, but it reported ' + observed)
    } else if (result.status === 'not-applicable') {
      failures.push(spec.id + ': must run with these lanes, but reported itself not applicable (' + short(result.detail) + ')')
    } else failures.push(spec.id + ': expected ' + expected.status + ', observed ' + observed)
    // An uncaught error in a dApp or wallet process is a finding, whatever the scenario concluded.
    // Where the release on that side is on record with one, exactly that one must occur.
    const uncaught = compareUncaught(result.peerErrors ?? [], expected.uncaught ?? [])
    for (const error of uncaught.unexpected) failures.push(spec.id + ': uncaught error in a peer (' + short(error) + ')')
    if (result.status !== 'error' && expected.uncaught?.length) {
      const record = spec.uncaughtOnRelease!
      const lane = input.lanes[record.side] + (record.side === 'dapp' ? ' dApp' : ' wallet')
      for (const error of uncaught.missing) drift.push(spec.id + ': the uncaught error on record for a ' + lane + ' did not occur (' + short(error) + '): its record is out of date')
      const recorded = [...new Set(result.peerErrors ?? [])].filter(error => !uncaught.unexpected.includes(error))
      if (recorded.length) sameAsRelease.push({ id: spec.id, note: record.note, detail: 'uncaught in a peer: ' + short(recorded.join(' | ')) })
    }
    return { id: spec.id, expected: expected.status, observed: result.status, asExpected: asExpected && uncaught.unexpected.length === 0 && uncaught.missing.length === 0 }
  })
  const count = (status: BeaconCheckStatus) => input.results.filter(result => result.status === status).length
  return {
    status: incomplete.length ? 'beacon-incomplete' as const
      : failures.length ? 'beacon-interop-failed' as const
        : drift.length ? 'beacon-expectation-drift' as const
          : 'beacon-interop-passed' as const,
    lanes: input.lanes,
    reasons: [...incomplete, ...failures, ...drift],
    /** Failures and uncaught errors the release shows as well, exactly as recorded. They do not change the status and are always listed. */
    sameAsRelease,
    counts: { scenarios: input.specs.length, pass: count('pass'), fail: count('fail'), timeout: count('timeout'), notApplicable: count('not-applicable'), error: count('error') },
    scenarios: rows
  }
}
