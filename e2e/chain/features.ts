// What each lane's Taquito must be able to do, pinned by the lane and so by its version. A case
// that finds a feature missing asks here before it accepts that. Without this list a build that
// can no longer load a key type would pass on its own lane, because the case would record
// "not supported" and stop.
//
// The entries say what full runs of each lane showed. A lane that is not listed has never run
// this suite: a missing feature fails there until the lane is pinned.

export type Feature = 'signer.tz1' | 'signer.tz2' | 'signer.tz3' | 'signer.tz4' | 'signer.tz5' | 'rpc.traceCode'

const everyKeyType = ['signer.tz1', 'signer.tz2', 'signer.tz3', 'signer.tz4', 'signer.tz5'] as const

export const requiredFeatures: Readonly<Record<string, readonly Feature[]>> = {
  // 25.1.1 and 25.2.0 load all five key types. RpcClient.traceCode came later.
  stable: everyKeyType,
  candidate: everyKeyType,
  remote: [...everyKeyType, 'rpc.traceCode']
}

/** Why the lane may not lack the feature, or undefined when its version is known not to have it. */
export function missingFeatureProblem(lane: string, feature: Feature): string | undefined {
  const required = requiredFeatures[lane]
  if (!required) return 'lane ' + lane + ' has no list of required features in e2e/chain/features.ts, so a missing ' + feature + ' cannot be accepted'
  return required.includes(feature) ? 'the Taquito version of lane ' + lane + ' must have ' + feature : undefined
}
