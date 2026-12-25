// Turns Beacon check results into one verdict per lane. The remote lane must pass every check
// and kill every mutant. A released lane must show exactly the outcomes recorded for it in the
// catalogue: a recorded failure that starts passing means the check no longer tells the
// versions apart, and that is reported as loudly as a new failure.
export type BeaconCheckStatus = 'pass' | 'fail' | 'not-applicable' | 'timeout'
export type BeaconLaneName = 'stable' | 'candidate' | 'remote' | 'historical'
export type BeaconCheckSpec = { id: string; expected: Record<BeaconLaneName, BeaconCheckStatus> }
export type BeaconCheckResult = { id: string; status: BeaconCheckStatus; detail: string }
export type BeaconMutationResult = {
  id: string
  /** False when the text to change was not found the expected number of times. */
  applied: boolean
  detail?: string
  kills: { id: string; status: BeaconCheckStatus }[]
}
export type BeaconVerdictStatus =
  | 'beacon-checks-as-expected'
  | 'beacon-regression'
  | 'beacon-controls-failed'
  | 'beacon-expectation-drift'
  | 'beacon-incomplete'

export function beaconVerdict(input: {
  lane: BeaconLaneName
  specs: readonly BeaconCheckSpec[]
  results: readonly BeaconCheckResult[]
  /** Required for the remote lane; released lanes have none. */
  mutations?: readonly BeaconMutationResult[]
  expectedMutations?: readonly { id: string; kills: readonly string[] }[]
  /** Problems with where the packages came from, such as bytes that differ from another pin. */
  provenanceProblems?: readonly string[]
}) {
  const incomplete: string[] = [...(input.provenanceProblems ?? [])]
  const regressions: string[] = []
  const drift: string[] = []
  const controls: string[] = []
  const byId = new Map<string, BeaconCheckResult[]>()
  for (const result of input.results) byId.set(result.id, [...(byId.get(result.id) ?? []), result])
  for (const id of byId.keys()) if (!input.specs.some(spec => spec.id === id)) incomplete.push('Result for unknown check ' + id)
  const rows = input.specs.map(spec => {
    const found = byId.get(spec.id) ?? []
    const expected = spec.expected[input.lane]
    if (found.length !== 1) {
      incomplete.push(found.length === 0 ? 'No result for ' + spec.id : found.length + ' results for ' + spec.id)
      return { id: spec.id, expected, observed: undefined, asExpected: false }
    }
    const observed = found[0]!.status
    if (observed !== expected) {
      const line = spec.id + ': expected ' + expected + ', observed ' + observed + ' (' + found[0]!.detail.slice(0, 300) + ')'
      if (input.lane === 'remote') regressions.push(line)
      else drift.push(line)
    }
    return { id: spec.id, expected, observed, asExpected: observed === expected }
  })

  if (input.lane === 'remote') {
    const expectedMutations = input.expectedMutations ?? []
    if (!input.mutations) incomplete.push('Mutation controls were not run')
    else {
      for (const expected of expectedMutations) {
        const found = input.mutations.filter(mutation => mutation.id === expected.id)
        if (found.length !== 1) { incomplete.push('Mutation control ' + expected.id + ' has ' + found.length + ' results'); continue }
        const mutation = found[0]!
        if (!mutation.applied) { controls.push('Mutation ' + mutation.id + ' is stale: ' + (mutation.detail ?? 'the text to change was not found')); continue }
        for (const id of expected.kills) {
          const kill = mutation.kills.filter(entry => entry.id === id)
          if (kill.length !== 1) incomplete.push('Mutation ' + mutation.id + ' has no result for ' + id)
          else if (kill[0]!.status !== 'fail') controls.push('Mutation ' + mutation.id + ' survived ' + id + ' (' + kill[0]!.status + ')')
        }
      }
      for (const mutation of input.mutations) {
        if (!expectedMutations.some(expected => expected.id === mutation.id)) incomplete.push('Result for unknown mutation ' + mutation.id)
      }
      // Every check the remote lane must pass needs at least one mutant that makes it fail,
      // unless it also passes on every released lane's own code path and is listed as such.
      for (const spec of input.specs) {
        if (!expectedMutations.some(expected => expected.kills.includes(spec.id))) controls.push('No mutation control targets ' + spec.id)
      }
    }
  } else if (input.mutations?.length) incomplete.push('Mutation controls belong to the remote lane only')

  const status: BeaconVerdictStatus = incomplete.length ? 'beacon-incomplete'
    : regressions.length ? 'beacon-regression'
      : controls.length ? 'beacon-controls-failed'
        : drift.length ? 'beacon-expectation-drift'
          : 'beacon-checks-as-expected'
  const count = (status: BeaconCheckStatus) => input.results.filter(result => result.status === status).length
  return {
    status,
    lane: input.lane,
    reasons: [...incomplete, ...regressions, ...controls, ...drift],
    counts: { checks: input.specs.length, pass: count('pass'), fail: count('fail'), timeout: count('timeout'), notApplicable: count('not-applicable') },
    mutants: input.mutations ? { total: input.mutations.length, killed: input.mutations.filter(mutation => mutation.applied && mutation.kills.every(kill => kill.status === 'fail')).length } : undefined,
    checks: rows
  }
}
