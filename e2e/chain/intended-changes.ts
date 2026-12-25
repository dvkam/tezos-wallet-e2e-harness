// Differences between lanes that Taquito made on purpose. Each entry pins the value on the
// older lane and on the newer lane at one path of a case's observation, and names the Taquito
// commits that explain it. The differential accepts a difference only when an entry matches it
// exactly. An entry whose change does not show up is reported too, because then the build under
// test lacks a change the release is supposed to carry.

export type LanePair = 'stable-candidate' | 'candidate-remote'
export type IntendedChange = {
  case: string
  between: LanePair
  // Dot path into the observation. '' means the whole observation.
  path: string
  from: unknown
  to: unknown
  // Short hashes in ecadlabs/taquito.
  commits: string[]
  note: string
}

export const intendedChanges: IntendedChange[] = []
