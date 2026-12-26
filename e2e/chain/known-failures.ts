import type { ConsumerLane } from '../../scripts/consumer-workspace.ts'

// Checks that fail on a lane for a known reason. A run whose only failures are these ends as
// `chain-known-failures` and exits 0, so the lane status can gate a release. Nothing else is
// excused: another failed check in the same case fails the run, and so does a crash. An entry
// whose check holds again fails the run too, with the request to remove it, so this list cannot
// go stale. Every entry names one check by its exact name and says why it fails.

export type KnownFailure = {
  case: string
  check: string
  lanes: readonly ConsumerLane[]
  reason: string
}

const everyLane = ['stable', 'candidate', 'remote'] as const
const storageLimit = 'With all three limits given and a storage limit that is too low, contract.transfer and contract.originate inject the operation. The preapply answer marks it backtracked with storage_exhausted, Taquito reads only failed results as errors, and the node includes the operation and takes the fee. confirmation() resolves, errors is empty, and only status says backtracked.'

export const knownFailures: readonly KnownFailure[] = [
  {
    case: 'signer.tz4', check: 'octez-client verifies SignResult.sig', lanes: ['stable', 'candidate'],
    reason: 'For a tz4 key, SignResult.sig holds the 96 signature bytes behind the prefix of a generic 64-byte signature, and octez-client does not read that. prefixSig and sbytes are right. Taquito fe00dd5b, after 25.2.0, makes sig the BLsig form.'
  },
  ...['allocating transfer with storage limit 0', 'origination with storage limit 10'].flatMap(label => [
    { case: 'limits.too-low', check: label + ': Taquito refuses to send it', lanes: everyLane, reason: storageLimit },
    { case: 'limits.too-low', check: label + ': the counter did not move', lanes: everyLane, reason: storageLimit },
    { case: 'limits.too-low', check: label + ': the balance did not move', lanes: everyLane, reason: storageLimit }
  ])
]
