import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  deliveredTwice, interopScenarios, interopSpecs, p2pDuplicateProblems, publicRelayHosts, publicSmoke, relayLossProblems, wcDeliveries, wcDuplicateProblems
} from '../e2e/beacon/checks/interop.ts'
import { Environment } from '../e2e/beacon/checks/scenario.ts'
import { interopScenarioIds, relayChecks } from '../e2e/beacon/run-checks.ts'
import { failedSends, filterUseProblems, recordFetch, type HttpRecord } from '../e2e/beacon/support/http-record.ts'
import {
  beaconExitCode, beaconInteropVerdict, interopExpected, interopNotApplicable,
  type BeaconCheckResult, type BeaconCheckStatus, type InteropLanes, type InteropSpec
} from '../scripts/beacon-verdict.ts'
import { interopOutcome, parseBeaconArgs } from '../scripts/run-beacon.ts'
import { acquireRunLock } from '../scripts/run-mutex.ts'

const pending = 'the open request was still pending twenty seconds after the wallet disconnected'
const specs: readonly InteropSpec[] = [
  { id: 'plain' },
  { id: 'wc', needs: 'walletconnect-wallet' },
  { id: 'upgrade-dapp', needs: 'older-dapp' },
  { id: 'upgrade-wallet', needs: 'older-wallet' },
  { id: 'old-defect', failsOnRelease: { side: 'dapp', lanes: ['historical', 'stable'], problems: [pending], note: 'Every 4.8.x dApp leaves the request open, as the release notes say.' } },
  { id: 'old-wallet-defect', failsOnRelease: { side: 'wallet', lanes: ['historical'], problems: ['the request was shown twice'], note: 'A 4.8.4 wallet shows a repeated request again, and later versions do not.' } }
]
const result = (id: string, status: BeaconCheckStatus, detail = 'ok'): BeaconCheckResult => ({ id, status, detail })
const notApplicable = (id: string, need: keyof typeof interopNotApplicable) => result(id, 'not-applicable', interopNotApplicable[need])
/** What a healthy run reports for these lanes. */
const healthy = (lanes: InteropLanes) => specs.map(spec => {
  const expected = interopExpected(spec, lanes)
  return expected.status === 'pass' ? result(spec.id, 'pass')
    : expected.status === 'fail' ? result(spec.id, 'fail', String(expected.problems[0]))
      : result(spec.id, 'not-applicable', (expected as { detail: string }).detail)
})
const judge = (lanes: InteropLanes, change: (results: BeaconCheckResult[]) => BeaconCheckResult[] = results => results) =>
  beaconInteropVerdict({ lanes, specs, results: change(healthy(lanes)) })
const swap = (replacement: BeaconCheckResult) => (results: BeaconCheckResult[]) => results.map(entry => entry.id === replacement.id ? replacement : entry)
const remoteWithCandidate: InteropLanes = { dapp: 'remote', wallet: 'candidate', upgradeFrom: 'candidate' }
const stableWithRemote: InteropLanes = { dapp: 'stable', wallet: 'remote', upgradeFrom: 'stable' }

test('the lane names decide what each scenario must do', () => {
  const expected = (lanes: InteropLanes) => specs.map(spec => interopExpected(spec, lanes).status)
  assert.deepEqual(expected(remoteWithCandidate), ['pass', 'pass', 'pass', 'not-applicable', 'pass', 'pass'])
  assert.deepEqual(expected({ dapp: 'candidate', wallet: 'remote', upgradeFrom: 'candidate' }), ['pass', 'pass', 'not-applicable', 'pass', 'pass', 'pass'])
  assert.deepEqual(expected({ dapp: 'remote', wallet: 'stable', upgradeFrom: 'stable' }), ['pass', 'not-applicable', 'pass', 'not-applicable', 'pass', 'pass'])
  assert.deepEqual(expected({ dapp: 'remote', wallet: 'historical' }), ['pass', 'not-applicable', 'not-applicable', 'not-applicable', 'pass', 'fail'])
  assert.deepEqual(expected(stableWithRemote), ['pass', 'pass', 'not-applicable', 'pass', 'fail', 'pass'])
  assert.deepEqual(expected({ dapp: 'historical', wallet: 'remote' }), ['pass', 'pass', 'not-applicable', 'not-applicable', 'fail', 'pass'])
  assert.deepEqual(expected({ dapp: 'historical', wallet: 'historical' }), ['pass', 'not-applicable', 'not-applicable', 'not-applicable', 'fail', 'fail'])
  assert.deepEqual(expected({ dapp: 'remote', wallet: 'remote' }), ['pass', 'pass', 'not-applicable', 'not-applicable', 'pass', 'pass'])
  // An older installation on both sides of a pairing of two other lanes upgrades both.
  assert.deepEqual(expected({ dapp: 'remote', wallet: 'candidate', upgradeFrom: 'stable' }), ['pass', 'pass', 'pass', 'pass', 'pass', 'pass'])
})

test('a pairing passes when every scenario does what its lanes call for', () => {
  const passed = judge(remoteWithCandidate)
  assert.equal(passed.status, 'beacon-interop-passed')
  assert.deepEqual(passed.reasons, [])
  assert.deepEqual(passed.sameAsRelease, [])
  assert.deepEqual(passed.counts, { scenarios: 6, pass: 5, fail: 0, timeout: 0, notApplicable: 1, error: 0 })
  const withOldDapp = judge(stableWithRemote)
  assert.equal(withOldDapp.status, 'beacon-interop-passed')
  assert.deepEqual(withOldDapp.sameAsRelease, [{ id: 'old-defect', note: 'Every 4.8.x dApp leaves the request open, as the release notes say.', detail: pending }])
  assert.equal(withOldDapp.counts.fail, 1)
})

test('a failed, timed-out or thrown scenario never passes the pairing', () => {
  const failed = judge(remoteWithCandidate, swap(result('plain', 'fail', 'signing failed: no signature')))
  assert.equal(failed.status, 'beacon-interop-failed')
  assert.deepEqual(failed.reasons, ['plain: expected pass, observed fail (signing failed: no signature)'])
  const timedOut = judge(remoteWithCandidate, swap(result('plain', 'timeout', 'The check did not finish within 240000 ms')))
  assert.equal(timedOut.status, 'beacon-interop-failed')
  const thrown = judge(remoteWithCandidate, swap(result('plain', 'error', 'The check threw: Peer exited with code 1')))
  assert.equal(thrown.status, 'beacon-incomplete')
  assert.deepEqual(thrown.reasons, ['plain did not produce a result: The check threw: Peer exited with code 1'])
})

test('a recorded failure excuses only that failure, on the dApp lanes it names', () => {
  // The same detail with a dApp lane the record does not name is a failure.
  const otherLane = judge(remoteWithCandidate, swap(result('old-defect', 'fail', pending)))
  assert.equal(otherLane.status, 'beacon-interop-failed')
  assert.deepEqual(otherLane.reasons, ['old-defect: expected pass, observed fail (' + pending + ')'])
  assert.deepEqual(otherLane.sameAsRelease, [])
  // Another detail, a timeout or a thrown check with a named lane is not the recorded failure.
  const otherReason = judge(stableWithRemote, swap(result('old-defect', 'fail', 'pairing failed: No PAIR_INIT event from the dapp within 30000 ms')))
  assert.equal(otherReason.status, 'beacon-interop-failed')
  assert.deepEqual(otherReason.reasons, ['old-defect: fails for another reason than recorded for a stable dApp (pairing failed: No PAIR_INIT event from the dapp within 30000 ms)'])
  assert.deepEqual(otherReason.sameAsRelease, [])
  assert.equal(judge(stableWithRemote, swap(result('old-defect', 'fail', pending + '; the dApp was not told that the channel closed'))).status, 'beacon-interop-failed')
  assert.equal(judge(stableWithRemote, swap(result('old-defect', 'timeout', 'The check did not finish within 240000 ms'))).status, 'beacon-interop-failed')
  assert.equal(judge(stableWithRemote, swap(result('old-defect', 'error', 'The check threw: Peer exited with code 1'))).status, 'beacon-incomplete')
  assert.equal(judge(stableWithRemote, swap(result('old-defect', 'not-applicable', 'This lane cannot run it at all'))).status, 'beacon-interop-failed')
})

test('a record about the wallet side follows the wallet lane, not the dApp lane', () => {
  const shownTwice = 'the request was shown twice'
  const oldWallet: InteropLanes = { dapp: 'remote', wallet: 'historical' }
  const recorded = judge(oldWallet)
  assert.equal(recorded.status, 'beacon-interop-passed')
  assert.deepEqual(recorded.sameAsRelease.map(entry => [entry.id, entry.detail]), [['old-wallet-defect', shownTwice]])
  // An old dApp with a patched wallet is not covered by the record.
  const oldDapp = judge({ dapp: 'historical', wallet: 'remote' }, swap(result('old-wallet-defect', 'fail', shownTwice)))
  assert.equal(oldDapp.status, 'beacon-interop-failed')
  assert.deepEqual(oldDapp.reasons, ['old-wallet-defect: expected pass, observed fail (' + shownTwice + ')'])
  assert.equal(judge({ dapp: 'remote', wallet: 'stable' }, swap(result('old-wallet-defect', 'fail', shownTwice))).status, 'beacon-interop-failed')
  const drifted = judge(oldWallet, swap(result('old-wallet-defect', 'pass')))
  assert.equal(drifted.status, 'beacon-expectation-drift')
  assert.deepEqual(drifted.reasons, ['old-wallet-defect passes with a historical wallet: its record of a failure on that lane is out of date'])
  assert.deepEqual(judge(oldWallet, swap(result('old-wallet-defect', 'fail', 'the request was shown three times'))).reasons,
    ['old-wallet-defect: fails for another reason than recorded for a historical wallet (the request was shown three times)'])
})

test('a recorded failure that passes is drift, also with the release on both sides', () => {
  for (const lanes of [stableWithRemote, { dapp: 'stable', wallet: 'stable' }, { dapp: 'historical', wallet: 'remote' }] as InteropLanes[]) {
    const drifted = judge(lanes, swap(result('old-defect', 'pass')))
    assert.equal(drifted.status, 'beacon-expectation-drift')
    assert.deepEqual(drifted.reasons, ['old-defect passes with a ' + lanes.dapp + ' dApp: its record of a failure on that lane is out of date'])
  }
  // A failure elsewhere outranks drift.
  assert.equal(judge(stableWithRemote, results => swap(result('plain', 'fail', 'x'))(swap(result('old-defect', 'pass'))(results))).status, 'beacon-interop-failed')
})

test('a scenario may be not applicable only where the lane names say so, with the recorded reason', () => {
  // A wallet build that lost its WalletConnect transport reports the scenario as not applicable.
  const lostTransport = judge(remoteWithCandidate, swap(notApplicable('wc', 'walletconnect-wallet')))
  assert.equal(lostTransport.status, 'beacon-interop-failed')
  assert.deepEqual(lostTransport.reasons, ['wc: must run with these lanes, but reported itself not applicable (' + interopNotApplicable['walletconnect-wallet'] + ')'])
  const skippedUpgrade = judge(remoteWithCandidate, swap(notApplicable('upgrade-dapp', 'older-dapp')))
  assert.equal(skippedUpgrade.status, 'beacon-interop-failed')
  // The other way round: a 4.8.x wallet cannot run a WalletConnect scenario, and no upgrade happens from the lane in use.
  const ranAnyway = judge({ dapp: 'remote', wallet: 'stable', upgradeFrom: 'stable' }, swap(result('wc', 'pass')))
  assert.equal(ranAnyway.status, 'beacon-interop-failed')
  assert.deepEqual(ranAnyway.reasons, ['wc: these lanes cannot run it, but it reported pass (ok)'])
  assert.equal(judge(remoteWithCandidate, swap(result('upgrade-wallet', 'pass'))).status, 'beacon-interop-failed')
  // Another reason than the recorded one does not count.
  assert.equal(judge({ dapp: 'remote', wallet: 'stable' }, swap(result('wc', 'not-applicable', 'The wallet could not be started'))).status, 'beacon-interop-failed')
  assert.equal(judge({ dapp: 'remote', wallet: 'stable' }, swap(result('upgrade-dapp', 'not-applicable', interopNotApplicable['older-wallet']))).status, 'beacon-interop-failed')
})

test('an uncaught error in a peer fails the pairing', () => {
  const noisy = judge(remoteWithCandidate, swap({ ...result('plain', 'pass'), peerErrors: ['Wallet: unhandled rejection: TypeError: x'] }))
  assert.equal(noisy.status, 'beacon-interop-failed')
  assert.deepEqual(noisy.reasons, ['plain: uncaught error in a peer (Wallet: unhandled rejection: TypeError: x)'])
  assert.equal(noisy.scenarios[0]!.asExpected, false)
  // No lane excuses it: not a release on that side, and not a scenario that fails as recorded.
  for (const lanes of [stableWithRemote, { dapp: 'remote', wallet: 'historical' }, { dapp: 'stable', wallet: 'stable' }] as InteropLanes[]) {
    for (const id of ['plain', 'old-defect', 'old-wallet-defect']) {
      const judged = judge(lanes, results => results.map(entry => entry.id === id ? { ...entry, peerErrors: ['Wallet: unhandled rejection: TypeError: fetch failed'] } : entry))
      assert.equal(judged.status, 'beacon-interop-failed', id + ' with ' + lanes.dapp + ' and ' + lanes.wallet)
    }
  }
})

test('an uncaught error on record for a release must occur on that side and lane, in full, and nowhere else', () => {
  const line = 'Wallet: unhandled rejection: TypeError: fetch failed'
  const note = 'A 4.8.x wallet does not handle the failure of its acknowledgement.'
  const noisy: readonly InteropSpec[] = [{ id: 'loss', uncaughtOnRelease: { side: 'wallet', lanes: ['historical', 'stable'], errors: [line], note } }]
  const run = (lanes: InteropLanes, peerErrors?: string[], status: BeaconCheckStatus = 'pass') =>
    beaconInteropVerdict({ lanes, specs: noisy, results: [{ ...result('loss', status), ...(peerErrors ? { peerErrors } : {}) }] })
  const oldWallet: InteropLanes = { dapp: 'remote', wallet: 'stable' }
  const recorded = run(oldWallet, [line, line])
  assert.equal(recorded.status, 'beacon-interop-passed')
  assert.deepEqual(recorded.sameAsRelease, [{ id: 'loss', note, detail: 'uncaught in a peer: ' + line }])
  assert.equal(recorded.scenarios[0]!.asExpected, true)
  assert.equal(run({ dapp: 'historical', wallet: 'historical' }, [line]).status, 'beacon-interop-passed')
  // The record is about the wallet side: a patched or 4.9.0 wallet must not show the error, whatever the dApp is.
  for (const lanes of [{ dapp: 'stable', wallet: 'remote' }, { dapp: 'remote', wallet: 'remote' }, { dapp: 'remote', wallet: 'candidate' }, { dapp: 'historical', wallet: 'candidate' }] as InteropLanes[]) {
    const regressed = run(lanes, [line])
    assert.equal(regressed.status, 'beacon-interop-failed', lanes.wallet)
    assert.deepEqual(regressed.reasons, ['loss: uncaught error in a peer (' + line + ')'])
    assert.deepEqual(regressed.sameAsRelease, [])
    assert.equal(run(lanes).status, 'beacon-interop-passed', lanes.wallet)
  }
  // The recorded error missing is drift. Another error is a finding, next to the recorded one or in its place.
  const gone = run(oldWallet)
  assert.equal(gone.status, 'beacon-expectation-drift')
  assert.deepEqual(gone.reasons, ['loss: the uncaught error on record for a stable wallet did not occur (' + line + '): its record is out of date'])
  assert.equal(gone.scenarios[0]!.asExpected, false)
  const more = run(oldWallet, [line, 'dApp: unhandled rejection: TypeError: fetch failed'])
  assert.equal(more.status, 'beacon-interop-failed')
  assert.deepEqual(more.reasons, ['loss: uncaught error in a peer (dApp: unhandled rejection: TypeError: fetch failed)'])
  assert.deepEqual(more.sameAsRelease.map(entry => entry.detail), ['uncaught in a peer: ' + line])
  for (const other of [line + ' (from @ecadlabs/beacon-wallet/dist/cjs/client/WalletClient.js:1:2)', 'Wallet: unhandled rejection: TypeError: fetch', 'Wallet: uncaught exception: TypeError: fetch failed']) {
    const judged = run(oldWallet, [other])
    assert.equal(judged.status, 'beacon-interop-failed', other)
    assert.deepEqual(judged.reasons, ['loss: uncaught error in a peer (' + other + ')', 'loss: the uncaught error on record for a stable wallet did not occur (' + line + '): its record is out of date'])
    assert.deepEqual(judged.sameAsRelease, [])
  }
  // The record does not excuse a failure of the scenario, and a thrown scenario is no drift.
  assert.equal(run(oldWallet, [line], 'fail').status, 'beacon-interop-failed')
  assert.equal(run(oldWallet, [line], 'timeout').status, 'beacon-interop-failed')
  const thrown = run(oldWallet, undefined, 'error')
  assert.equal(thrown.status, 'beacon-incomplete')
  assert.equal(thrown.reasons.length, 1)
  // Only a release can be on record, and the record must say what and why.
  const onRemote: InteropSpec = { id: 'loss', uncaughtOnRelease: { side: 'wallet', lanes: ['stable', 'remote'], errors: [line], note } }
  assert.deepEqual(beaconInteropVerdict({ lanes: oldWallet, specs: [onRemote], results: [{ ...result('loss', 'pass'), peerErrors: [line] }] }).reasons, ['loss: an uncaught error cannot be recorded for the remote lane'])
  for (const vague of [{ errors: [], note }, { errors: [line], note: 'It happens.' }]) {
    const spec: InteropSpec = { id: 'loss', uncaughtOnRelease: { side: 'wallet', lanes: ['stable'], ...vague } }
    const judged = beaconInteropVerdict({ lanes: oldWallet, specs: [spec], results: [{ ...result('loss', 'pass'), ...(vague.errors.length ? { peerErrors: [line] } : {}) }] })
    assert.equal(judged.status, 'beacon-incomplete')
    assert.deepEqual(judged.reasons, ['loss: the record of an uncaught error on a release names no lane, no error or no reason'])
  }
  // A scenario that the lanes cannot run has no uncaught error on record either.
  const needsWalletConnect: InteropSpec = { id: 'loss', needs: 'walletconnect-wallet', uncaughtOnRelease: { side: 'wallet', lanes: ['stable'], errors: [line], note } }
  assert.equal(beaconInteropVerdict({ lanes: oldWallet, specs: [needsWalletConnect], results: [notApplicable('loss', 'walletconnect-wallet')] }).status, 'beacon-interop-passed')
})

test('missing, repeated and unknown results and an unexplained record make the verdict incomplete', () => {
  assert.deepEqual(judge(remoteWithCandidate, results => results.slice(1)).reasons, ['No result for plain'])
  assert.equal(judge(remoteWithCandidate, results => results.slice(1)).status, 'beacon-incomplete')
  assert.deepEqual(judge(remoteWithCandidate, results => [...results, results[0]!]).reasons, ['2 results for plain'])
  assert.deepEqual(judge(remoteWithCandidate, results => [...results, result('other', 'pass')]).reasons, ['Result for unknown scenario other'])
  const vague: InteropSpec = { id: 'vague', failsOnRelease: { side: 'dapp', lanes: ['stable'], problems: [], note: 'It fails.' } }
  const judged = beaconInteropVerdict({ lanes: remoteWithCandidate, specs: [vague], results: [result('vague', 'pass')] })
  assert.equal(judged.status, 'beacon-incomplete')
  assert.deepEqual(judged.reasons, ['vague: the record of its failure on a release names no lane, no problem or no reason'])
  assert.equal(beaconInteropVerdict({ lanes: remoteWithCandidate, specs: [{ id: 'a' }, { id: 'a' }], results: [result('a', 'pass')] }).status, 'beacon-incomplete')
})

test('only a pairing that passed exits 0', () => {
  assert.equal(beaconExitCode('beacon-interop-passed'), 0)
  assert.equal(beaconExitCode('beacon-public-smoke-passed'), 0)
  for (const status of ['beacon-interop-failed', 'beacon-expectation-drift', 'beacon-incomplete', 'beacon-public-smoke-failed', 'interrupted', 'failed', 'running']) assert.equal(beaconExitCode(status), 1, status)
})

test('the record of what releases show is exactly three failures and one uncaught error', () => {
  assert.deepEqual(interopSpecs.filter(spec => spec.failsOnRelease).map(spec => [spec.id, spec.failsOnRelease!.side, spec.failsOnRelease!.lanes, spec.failsOnRelease!.problems]), [
    ['p2p.duplicate-delivery', 'wallet', ['historical'], ['the wallet application was shown 2 requests for one sign request: sign_payload_request, sign_payload_request']],
    ['p2p.disconnect-ends-open-request', 'dapp', ['historical', 'stable', 'candidate', 'remote'], [pending]],
    ['wc.plain-wallet', 'dapp', ['historical', 'stable'], ['an unmatched acknowledgement was delivered']]
  ])
  assert.deepEqual(interopSpecs.filter(spec => spec.uncaughtOnRelease).map(spec => [spec.id, spec.uncaughtOnRelease!.side, spec.uncaughtOnRelease!.lanes, spec.uncaughtOnRelease!.errors]), [
    ['p2p.relay-loss-before-ack', 'wallet', ['historical', 'stable'], ['Wallet: unhandled rejection: TypeError: fetch failed']]
  ])
  for (const spec of interopSpecs) assert.ok(!spec.uncaughtOnRelease || spec.uncaughtOnRelease.note.length > 40, spec.id)
  for (const spec of interopSpecs) assert.ok(!spec.failsOnRelease || spec.failsOnRelease.note.length > 40, spec.id)
  assert.deepEqual(interopSpecs.filter(spec => spec.needs).map(spec => [spec.id, spec.needs]), [
    ['p2p.upgrade-dapp-in-place', 'older-dapp'],
    ['p2p.upgrade-wallet-in-place', 'older-wallet'],
    ['wc.session', 'walletconnect-wallet'],
    ['wc.relay-loss-during-request', 'walletconnect-wallet'],
    ['wc.duplicate-delivery', 'walletconnect-wallet'],
    ['wc.expired-pairing', 'walletconnect-wallet']
  ])
})

test('the scenario list, its specification and the documentation agree', async () => {
  assert.equal(new Set(interopScenarioIds).size, interopScenarioIds.length)
  assert.deepEqual(interopSpecs.map(spec => spec.id), interopScenarioIds)
  const page = await readFile(new URL('../docs/beacon-patches.md', import.meta.url), 'utf8')
  for (const id of [...interopScenarioIds, 'public.p2p-smoke']) assert.ok(page.includes('`' + id + '`'), 'docs/beacon-patches.md does not mention ' + id)
})

test('the relay record shows whether a WalletConnect message was delivered twice', () => {
  const log = [
    { at: 1, method: 'irn_publish', tag: 1108, message: 'request' },
    { at: 2, method: 'deliver', tag: 1108, message: 'request', clients: 1 },
    { at: 3, method: 'deliver', tag: 1108, message: 'request', clients: 1 },
    { at: 4, method: 'acknowledged', tag: 1108, message: 'request' },
    { at: 5, method: 'irn_publish', tag: 1109, message: 'response' },
    { at: 6, method: 'deliver', tag: 1109, message: 'response', clients: 1 },
    { at: 7, method: 'deliver', tag: 1109, message: 'response', clients: 0 },
    { at: 8, method: 'irn_publish', tag: 1109, message: 'another' }
  ]
  assert.deepEqual(wcDeliveries(log, 1108), [2])
  assert.deepEqual(wcDeliveries(log, 1109), [1, 0])
  assert.deepEqual(wcDeliveries(log, 1100), [])
  assert.equal(deliveredTwice('the request to the wallet', [2]), undefined)
  assert.equal(deliveredTwice('the request to the wallet', [1]), 'the relay did not deliver the request to the wallet twice: 1 messages, delivered 1 times')
  assert.equal(deliveredTwice('the response to the dApp', []), 'the relay did not deliver the response to the dApp twice: no such message passed it')
  assert.equal(deliveredTwice('the response to the dApp', [2, 2]), 'the relay did not deliver the response to the dApp twice: 2 messages, delivered 2 and 2 times')
  assert.equal(deliveredTwice('the response to the dApp', [3]), 'the relay did not deliver the response to the dApp twice: 1 messages, delivered 3 times')
})

test('a duplicate-delivery scenario reports each thing that went wrong', () => {
  const p2p = { requestDeliveries: [2], answerDeliveries: [2, 2], shown: ['sign_payload_request'], successes: 1 }
  assert.deepEqual(p2pDuplicateProblems(p2p), [])
  // The record of the 4.8.4 wallet is this text.
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, shown: ['sign_payload_request', 'sign_payload_request'] }), ['the wallet application was shown 2 requests for one sign request: sign_payload_request, sign_payload_request'])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, shown: [] }), ['the wallet application was shown 0 requests for one sign request: '])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, requestDeliveries: [1] }), ['the relay sent the wallet 1 messages from the dApp, 1 times instead of the request twice'])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, requestDeliveries: [] }), ['the relay sent the wallet no message from the dApp instead of the request twice'])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, requestDeliveries: [2, 2] }), ['the relay sent the wallet 2 messages from the dApp, 2 and 2 times instead of the request twice'])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, answerDeliveries: [2, 1] }), ['the relay sent the dApp 2 messages from the wallet, 2 and 1 times instead of the acknowledgement and the response twice each'])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, answerDeliveries: [2] }), ['the relay sent the dApp 1 messages from the wallet, 2 times instead of the acknowledgement and the response twice each'])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, successes: 2 }), ['the dApp reported 2 responses for one sign request'])
  assert.deepEqual(p2pDuplicateProblems({ ...p2p, successes: 0 }), ['the dApp reported 0 responses for one sign request'])
  assert.deepEqual(p2pDuplicateProblems({ first: 'Timeout: no answer', requestDeliveries: [1], answerDeliveries: [], shown: [], successes: 0, second: 'Timeout: no answer' }), [
    'signing failed: Timeout: no answer',
    'the relay sent the wallet 1 messages from the dApp, 1 times instead of the request twice',
    'the relay sent the dApp no message from the wallet instead of the acknowledgement and the response twice each',
    'the wallet application was shown 0 requests for one sign request: ',
    'the dApp reported 0 responses for one sign request',
    'signing after the repeated delivery failed: Timeout: no answer'
  ])

  const wc = { requestDeliveries: [2], responseDeliveries: [2], shown: ['sign_payload_request'], successes: 1 }
  assert.deepEqual(wcDuplicateProblems(wc), [])
  assert.deepEqual(wcDuplicateProblems({ ...wc, shown: ['sign_payload_request', 'sign_payload_request'] }), ['the wallet application was shown 2 requests for one sign request'])
  assert.deepEqual(wcDuplicateProblems({ ...wc, shown: [] }), ['the wallet application was shown 0 requests for one sign request'])
  assert.deepEqual(wcDuplicateProblems({ ...wc, successes: 2 }), ['the dApp reported 2 responses for one sign request'])
  assert.deepEqual(wcDuplicateProblems({ ...wc, requestDeliveries: [1] }), ['the relay did not deliver the request to the wallet twice: 1 messages, delivered 1 times'])
  assert.deepEqual(wcDuplicateProblems({ ...wc, responseDeliveries: [] }), ['the relay did not deliver the response to the dApp twice: no such message passed it'])
  assert.deepEqual(wcDuplicateProblems({ ...wc, signed: 'Timeout: no answer', successes: 0 }), ['signing failed: Timeout: no answer', 'the dApp reported 0 responses for one sign request'])
})

test('a relay-loss scenario requires that the relays were down, and before the acknowledgement that they had not taken it', () => {
  const quiet = { acknowledgementsTaken: 0, sendsFailed: 1, servedWhileDown: 0 }
  assert.deepEqual(relayLossProblems('before-acknowledgement', quiet), [])
  assert.deepEqual(relayLossProblems('before-acknowledgement', { ...quiet, acknowledgementsTaken: 1 }), ['the relays had taken the wallet\'s acknowledgement before they went down, so its loss was not exercised'])
  // A wallet that never tries to acknowledge loses nothing, however well it answers later.
  assert.deepEqual(relayLossProblems('before-acknowledgement', { ...quiet, sendsFailed: 0 }), ['the wallet tried to send no message while the relays were down, so the loss of its acknowledgement was not exercised'])
  // Once the dApp has the acknowledgement the relay has taken it, and that is the other scenario.
  assert.deepEqual(relayLossProblems('acknowledged', { ...quiet, acknowledgementsTaken: 1, sendsFailed: 0 }), [])
  for (const moment of ['acknowledged', 'before-acknowledgement'] as const) {
    assert.deepEqual(relayLossProblems(moment, { ...quiet, servedWhileDown: 2 }), ['the relays served 2 requests while they were down'])
    assert.deepEqual(relayLossProblems(moment, { ...quiet, approved: 'Peer command timed out' }), ['the wallet could not answer after the relays came back: Peer command timed out'])
    assert.deepEqual(relayLossProblems(moment, { ...quiet, answer: 'no signature' }), ['the dApp did not get the answer: no signature'])
  }
})

test('the runner judges a pairing from the whole results: a failure, a peer error or a missing scenario is never a pass', () => {
  const recorded = (lanes: InteropLanes) => interopSpecs.map(spec => {
    const expected = interopExpected(spec, lanes)
    const detail = expected.status === 'fail' ? expected.problems.map(String).join('; ') : expected.status === 'not-applicable' ? expected.detail : 'ok'
    return { id: spec.id, status: expected.status, detail, durationMs: 1, ...(expected.uncaught ? { peerErrors: expected.uncaught.map(String) } : {}) }
  })
  const remote: InteropLanes = { dapp: 'remote', wallet: 'remote' }
  const clean = interopOutcome(remote, recorded(remote))
  assert.equal(clean.status, 'beacon-interop-passed', clean.report.reasons.join(' | '))
  assert.deepEqual(clean.report.sameAsRelease.map(entry => entry.id), ['p2p.disconnect-ends-open-request'])
  assert.deepEqual(clean.report.counts, { scenarios: 17, pass: 14, fail: 1, timeout: 0, notApplicable: 2, error: 0 })
  assert.equal(clean.report.scenarios.length, 17)

  const failing = interopOutcome(remote, recorded(remote).map(entry => entry.id === 'p2p.session' ? { ...entry, status: 'fail' as const, detail: 'signing failed: no signature' } : entry))
  assert.equal(failing.status, 'beacon-interop-failed')
  assert.deepEqual(failing.report.reasons, ['p2p.session: expected pass, observed fail (signing failed: no signature)'])
  // The reviewer's break: a patched wallet that leaves the failure of its acknowledgement unhandled.
  const unhandled = interopOutcome(remote, recorded(remote).map(entry => entry.id === 'p2p.relay-loss-before-ack' ? { ...entry, peerErrors: ['Wallet: unhandled rejection: TypeError: fetch failed'] } : entry))
  assert.equal(unhandled.status, 'beacon-interop-failed')
  assert.deepEqual(unhandled.report.reasons, ['p2p.relay-loss-before-ack: uncaught error in a peer (Wallet: unhandled rejection: TypeError: fetch failed)'])
  assert.equal(interopOutcome(remote, recorded(remote).slice(1)).status, 'beacon-incomplete')
  assert.deepEqual(interopOutcome(remote, recorded(remote), ['--only']).report.reasons, ['Run with --only, which is for development only'])
  assert.equal(interopOutcome(remote, recorded(remote).map(entry => entry.id === 'p2p.two-dapps' ? { ...entry, status: 'error' as const, detail: 'The check threw: Peer exited with code 1' } : entry)).status, 'beacon-incomplete')
  const refused = interopOutcome(remote, recorded(remote).map((entry, index) => index < 4 ? { ...entry, refusedHosts: ['verify.walletconnect.org:443'] } : entry))
  assert.deepEqual(refused.report.refusedHosts, { 'verify.walletconnect.org:443': 4 })

  // With a 4.8.x wallet the same error is on record: it must occur, and it is listed.
  for (const wallet of ['stable', 'historical'] as const) {
    const lanes: InteropLanes = { dapp: 'remote', wallet }
    const old = interopOutcome(lanes, recorded(lanes))
    assert.equal(old.status, 'beacon-interop-passed', old.report.reasons.join(' | '))
    assert.ok(old.report.sameAsRelease.some(entry => entry.id === 'p2p.relay-loss-before-ack' && entry.detail === 'uncaught in a peer: Wallet: unhandled rejection: TypeError: fetch failed'))
    const gone = interopOutcome(lanes, recorded(lanes).map(entry => entry.id === 'p2p.relay-loss-before-ack' ? { id: entry.id, status: entry.status, detail: entry.detail, durationMs: 1 } : entry))
    assert.equal(gone.status, 'beacon-expectation-drift')
    assert.deepEqual(gone.report.reasons, ['p2p.relay-loss-before-ack: the uncaught error on record for a ' + wallet + ' wallet did not occur (Wallet: unhandled rejection: TypeError: fetch failed): its record is out of date'])
    // The record is for that scenario only.
    assert.equal(interopOutcome(lanes, recorded(lanes).map(entry => entry.id === 'p2p.relay-loss-during-request' ? { ...entry, peerErrors: ['Wallet: unhandled rejection: TypeError: fetch failed'] } : entry)).status, 'beacon-interop-failed')
  }
})

test('a peer records its own Matrix requests, the filter it was given and what failed', async () => {
  const base = 'https://relay.test/_matrix/client/v3'
  const answers: Record<string, () => Response> = {
    ['POST ' + base + '/user/%40me%3Arelay.test/filter']: () => Response.json({ filter_id: '7' }),
    ['GET ' + base + '/sync?filter=7&timeout=0']: () => Response.json({ next_batch: 's1' }),
    ['GET ' + base + '/sync?filter=8']: () => Response.json({ next_batch: 's1' }),
    ['GET ' + base + '/sync']: () => Response.json({ next_batch: 's1' })
  }
  const http: HttpRecord[] = []
  const recorded = recordFetch(async (input, init) => {
    const answer = answers[(init?.method ?? 'GET') + ' ' + String(input)]
    if (!answer) throw new TypeError('fetch failed')
    return answer()
  }, record => http.push(record))
  const from = Date.now()
  const upload = await recorded(base + '/user/%40me%3Arelay.test/filter', { method: 'POST', body: '{}' })
  assert.deepEqual(await upload.json(), { filter_id: '7' }, 'the SDK still reads the answer')
  await recorded(base + '/sync')
  await recorded(base + '/sync?filter=8')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(filterUseProblems('dApp', http), ['no answered /sync request of the dApp named its filter'])
  await recorded(base + '/sync?filter=7&timeout=0')
  assert.deepEqual(filterUseProblems('dApp', http), [])
  assert.deepEqual(filterUseProblems('dApp', http.filter(record => !record.path.endsWith('/filter'))), ['the dApp uploaded no sync filter'])
  assert.deepEqual(filterUseProblems('dApp', http.map(record => record.filter === '7' ? { ...record, status: 429 } : record)), ['no answered /sync request of the dApp named its filter'])

  const send = base + '/rooms/!room%3Arelay.test/send/m.room.message/m1'
  await assert.rejects(recorded(base + '/sync?filter=9'), { name: 'TypeError', message: 'fetch failed' })
  assert.equal(failedSends(http, from, Infinity), 0, 'a failed /sync is no message')
  await assert.rejects(recorded(send, { method: 'PUT', body: '{}' }), { name: 'TypeError', message: 'fetch failed' })
  assert.equal(failedSends(http, from, Infinity), 1)
  assert.equal(failedSends(http, http.at(-1)!.endedAt + 1, Infinity), 0, 'only what failed in the given time counts')
  assert.equal(failedSends(http, from, http.at(-1)!.endedAt), 0)
})

test('the public smoke takes the run lock of the wallet runs and gives it back', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'beacon-interop-test-'))
  const file = path.join(directory, 'lock', 'real-wallet.lock')
  // No Beacon packages: a run that gets the lock ends at the install, before any network access.
  const smoke = () => {
    const run = spawnSync(process.execPath, ['scripts/run-beacon.ts', 'public-smoke'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, PATH: directory, TMPDIR: directory, WALLET_ARTIFACT_ROOT: directory, WALLET_RUN_LOCK: file }, encoding: 'utf8', timeout: 60_000
    })
    const report = /^Report directory: (.+)$/m.exec(run.stdout)?.[1]
    assert.ok(report, run.stdout + run.stderr)
    reports.push(report)
    return { status: run.status, error: (JSON.parse(readFileSync(path.join(report, 'result.json'), 'utf8')) as { error: string }).error }
  }
  const reports: string[] = []
  try {
    const lock = acquireRunLock(file, { runId: 'other-run', target: 'temple lifecycle', lane: 'candidate', startedAt: new Date().toISOString(), directory })
    const refused = smoke()
    assert.equal(refused.status, 1)
    assert.match(refused.error, /Another real-wallet run holds the run lock/)
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { runId: string }).runId, 'other-run')
    lock.release()
    assert.match(smoke().error, /^Remote Beacon packages are not ready/)
    assert.equal(existsSync(file), false)
  } finally {
    for (const report of [directory, ...reports]) await rm(report, { recursive: true, force: true })
  }
})

test('only the public smoke may let a peer reach another machine', async () => {
  assert.deepEqual(publicSmoke.publicHosts, publicRelayHosts)
  assert.deepEqual(publicRelayHosts, [1, 2, 3, 4, 5, 6, 7, 8].map(number => 'beacon-node-' + number + '.octez.io'))
  for (const check of [...interopScenarios, ...relayChecks]) assert.equal(check.publicHosts, undefined, check.id)
  const directory = await mkdtemp(path.join(os.tmpdir(), 'beacon-interop-test-'))
  const tls = { key: '', cert: '', certPath: '' }
  try {
    const local = await Environment.create({ dapp: directory, wallet: directory }, tls, directory, 'local')
    await assert.rejects(local.peer('dapp', 'dApp', { allowHosts: [publicRelayHosts[0]] }), /The peer dApp may not reach other machines: this check names no such host/)
    await assert.rejects(local.peer('wallet', 'Wallet', { allowHosts: [] , matrixNodes: {} }).then(() => undefined), /Peer exited/)
    const smoke = await Environment.create({ dapp: directory, wallet: directory }, tls, directory, 'smoke', publicRelayHosts)
    await assert.rejects(smoke.peer('dapp', 'dApp', { allowHosts: [...publicRelayHosts, 'relay.example'] }), /may not reach other machines/)
    await assert.rejects(smoke.peer('dapp', 'dApp', { allowHosts: 'beacon-node-1.octez.io' }), /may not reach other machines/)
    // Hosts the check names pass this rule; the peer then fails for lack of an installation.
    await assert.rejects(smoke.peer('dapp', 'dApp', { allowHosts: publicRelayHosts }), /Peer exited/)
    await local.close()
    await smoke.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('interop arguments name a dApp lane, a wallet lane and known scenarios', () => {
  assert.deepEqual(parseBeaconArgs(['interop', '--dapp', 'remote', '--wallet', 'candidate']),
    { mode: 'interop', dapp: 'remote', wallet: 'candidate', upgradeFrom: undefined, only: undefined })
  assert.deepEqual(parseBeaconArgs(['interop', '--wallet', 'remote', '--dapp', 'stable', '--upgrade-from', 'stable', '--only', 'p2p.session']),
    { mode: 'interop', dapp: 'stable', wallet: 'remote', upgradeFrom: 'stable', only: ['p2p.session'] })
  assert.deepEqual(parseBeaconArgs(['public-smoke']), { mode: 'public-smoke' })
  assert.throws(() => parseBeaconArgs(['interop', '--dapp', 'remote']), /Use --dapp <lane> --wallet <lane>/)
  assert.throws(() => parseBeaconArgs(['interop', '--dapp', 'next', '--wallet', 'remote']), /Unknown or incomplete option: --dapp/)
  assert.throws(() => parseBeaconArgs(['interop', '--dapp', 'remote', '--wallet', 'remote', '--only', 'nope']), /Unknown scenario: nope/)
})

test('an interop run that cannot install its lanes ends as failed with exit code 1, and its result names the harness state', async () => {
  const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
  const directory = await mkdtemp(path.join(os.tmpdir(), 'beacon-interop-test-'))
  const temporary = path.join(directory, 'tmp')
  try {
    // An npm that fails at once: the install ends before any network access. git stays on the path.
    await mkdir(temporary)
    await writeFile(path.join(directory, 'npm'), '#!/bin/sh\nexit 7\n')
    await chmod(path.join(directory, 'npm'), 0o755)
    const run = spawnSync(process.execPath, ['scripts/run-beacon.ts', 'interop', '--dapp', 'stable', '--wallet', 'candidate'], {
      cwd: sourceRoot, env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH, TMPDIR: temporary }, encoding: 'utf8', timeout: 60_000
    })
    const report = /^Report directory: (.+)$/m.exec(run.stdout)?.[1]
    assert.ok(report, run.stdout + run.stderr)
    try {
      assert.equal(run.status, 1, run.stdout + run.stderr)
      assert.match(run.stdout, /^failed, exit 1$/m)
      const result = JSON.parse(await readFile(path.join(report, 'result.json'), 'utf8')) as Record<string, unknown>
      assert.equal(result.status, 'failed')
      assert.deepEqual([result.suite, result.dapp, result.wallet, result.upgradeFrom], ['beacon-interop', 'stable', 'candidate', null])
      assert.match(String(result.error), /npm ci/)
      assert.equal(typeof result.dirtySource, 'boolean')
      // A consumer workspace is a copy without a repository; there the commit is unknown.
      const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' })
      if (head.status === 0) assert.equal(result.harnessCommit, head.stdout.trim())
      assert.deepEqual(await readdir(temporary), [])
    } finally {
      await rm(report, { recursive: true, force: true })
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
