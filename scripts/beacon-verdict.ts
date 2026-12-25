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

/** Only a run whose checks came out as recorded exits 0. Known failures are listed, never hidden. */
export const beaconExitCode = (status: string) => status === 'beacon-checks-as-expected' || status === 'beacon-known-failures' ? 0 : 1

const short = (text: string) => text.length > 300 ? text.slice(0, 300) + '...' : text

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
  const incomplete: string[] = [...(input.provenanceProblems ?? [])]
  for (const option of input.developmentOptions ?? []) incomplete.push('Run with ' + option + ', which is for development only')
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
