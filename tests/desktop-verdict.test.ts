import assert from 'node:assert/strict'
import { test } from 'node:test'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'
import { desktopArtifactSchemas, desktopPins, desktopVerdict } from '../scripts/desktop-verdict.ts'
import { completeAttempts, pairedOverMatrix, passedStats, pinnedArtifact } from './desktop-fixture.ts'

test('three incomplete desktop wallet attempts remain diagnostic failures with their stages', () => {
  const attempts = [0, 1, 2].map(attempt => ({
    attempt, wallet: 'maroni', picker: 'p2p', workflow: 'failed',
    stage: attempt === 0 ? 'permission-rejection' : 'recovery-after-signing-rejection',
    steps: ['onboarded public test account'], signedRequests: [], health: null
  }))
  const result = desktopVerdict('maroni', attempts, { expected: 0, unexpected: 3, skipped: 0, flaky: 0 })
  assert.equal(result.status, 'diagnostic-failed')
  assert.equal(result.attempts.length, 3)
  assert.equal(result.attempts[1]?.stage, 'recovery-after-signing-rejection')
  assert.deepEqual(result.findings.protocol, [])
  const observed = attempts.map(attempt => attempt.attempt === 1 ? {
    ...attempt, signingTypeContract: { expected: 'micheline', observed: null }
  } : attempt)
  assert.deepEqual(desktopVerdict('maroni', observed, { expected: 0, unexpected: 3, skipped: 0, flaky: 0 }).findings.protocol, [{
    attempt: 1, source: 'contract', finding: { expected: 'micheline', observed: null }
  }])
})
test('completed evidence passes only with independent signatures and exact identity', () => {
  assert.equal(desktopVerdict('maroni', completeAttempts(), passedStats).status, 'workflow-passed')
  assert.equal(desktopVerdict('amami', completeAttempts('amami'), passedStats).status, 'workflow-passed')
  const changed = completeAttempts()
  changed[0]!.signedRequests[1]!.requestedPayload += '00'
  assert.equal(desktopVerdict('maroni', changed, passedStats).status, 'diagnostic-failed')
})
test('reported success cannot replace missing or stale public signature evidence', () => {
  const attempts = completeAttempts()
  attempts[1]!.signedRequests[1]!.id = 'first'
  assert.equal(desktopVerdict('maroni', attempts, passedStats).status, 'diagnostic-failed')
})
test('a desktop wallet requires matching fresh acknowledgements and responses for grants and rejections', () => {
  for (const change of [
    (requests: ReturnType<typeof completeAttempts>[number]['beaconRequests']) => { requests[0]!.responseId = 'stale' },
    (requests: ReturnType<typeof completeAttempts>[number]['beaconRequests']) => { requests[4]!.requestId = requests[4]!.responseId = 'first' },
    (requests: ReturnType<typeof completeAttempts>[number]['beaconRequests']) => { requests.pop() }
  ]) {
    const attempts = completeAttempts()
    change(attempts[0]!.beaconRequests)
    const result = desktopVerdict('maroni', attempts, passedStats)
    assert.equal(result.status, 'diagnostic-failed')
    assert.ok(result.reasons.includes('Missing, mismatched, or stale Beacon request correlation'))
  }
})
test('valid cryptography remains visible while metadata and wallet health keep acceptance non-green', () => {
  const attempts = completeAttempts()
  attempts[0]!.signedRequests[0]!.signingType = 'missing'
  const metadata = desktopVerdict('maroni', attempts, passedStats)
  assert.equal(metadata.workflow, 'passed')
  assert.equal(metadata.status, 'workflow-passed-with-contract-findings')
  const findings = completeAttempts().map(attempt => ({
    ...attempt, health: { ...attempt.health, wallet: { status: 'degraded', findings: ['DNS failure'], canceledRequests: [] } }
  }))
  assert.equal(desktopVerdict('maroni', findings, passedStats).status, 'workflow-passed-with-wallet-findings')
})
test('evidence is bound to the wallet it names and to that wallet\'s pinned artifact', () => {
  for (const wallet of desktopWalletNames) {
    const other = desktopWalletNames.find(name => name !== wallet)!
    // The wallet evaluated must be the wallet the attempts name.
    const misnamed = desktopVerdict(other, completeAttempts(wallet), passedStats)
    assert.equal(misnamed.status, 'diagnostic-failed')
    assert.ok(misnamed.reasons.includes('Evidence names ' + wallet + ', not ' + other))
    // Another wallet's verified archive cannot stand in for this one.
    const swapped = completeAttempts(wallet)
    swapped[0]!.artifact = pinnedArtifact(other)
    const result = desktopVerdict(wallet, swapped, passedStats)
    assert.equal(result.status, 'diagnostic-failed')
    assert.ok(result.reasons.includes('Missing artifact, runtime or health evidence'))
    const repinned = completeAttempts(wallet)
    repinned[2]!.artifact = { ...pinnedArtifact(wallet), archiveSha256: 'a'.repeat(64) }
    assert.equal(desktopVerdict(wallet, repinned, passedStats).status, 'diagnostic-failed')
  }
  const legacy = completeAttempts().map(attempt => ({ ...attempt, wallet: 'umami' }))
  assert.equal(desktopVerdict('maroni', legacy, passedStats).status, 'diagnostic-failed')
  const fork = completeAttempts().map(attempt => ({ ...attempt, artifact: { ...attempt.artifact, distribution: 'forked-linux-deb', qualifiesPublished: false } }))
  assert.equal(desktopVerdict('maroni', fork, passedStats).status, 'diagnostic-failed')
})
test('rejection outcomes must match the behaviour each pin declares from its source', () => {
  const reason = (wallet: string) => 'Rejection outcome differs from the behaviour declared in the ' + wallet + ' pin'
  for (const wallet of desktopWalletNames) {
    const { rejection, sourceCommit } = desktopPins[wallet]
    assert.deepEqual([rejection.permission, rejection.signing, rejection.operation], [
      { errorCode: 'NOT_GRANTED_ERROR' },
      { errorCode: 'ABORTED_ERROR', connection: 'revoked' },
      { errorCode: 'ABORTED_ERROR', connection: 'kept' }
    ])
    assert.ok(rejection.source.includes('/blob/' + sourceCommit + '/'), 'The declaration must cite the pinned source')
    for (const change of [
      (attempt: ReturnType<typeof completeAttempts>[number]) => { attempt.signingRejectionContract.code = 'NOT_GRANTED_ERROR' },
      (attempt: ReturnType<typeof completeAttempts>[number]) => { attempt.permissionRejectionContract.code = 'ABORTED_ERROR' },
      (attempt: ReturnType<typeof completeAttempts>[number]) => { delete (attempt as Partial<typeof attempt>).permissionRejectionContract }
    ]) {
      const attempts = completeAttempts(wallet)
      change(attempts[2]!)
      const result = desktopVerdict(wallet, attempts, passedStats)
      assert.equal(result.status, 'diagnostic-failed')
      assert.ok(result.reasons.includes(reason(wallet)))
    }
    // A wallet that kept the connection after a rejected signature would leave an account behind.
    const kept = completeAttempts(wallet).map(attempt => ({
      ...attempt, signingRejectionContract: { ...attempt.signingRejectionContract, observedAccount: { address: 'tz1' } }
    }))
    assert.equal(desktopVerdict(wallet, kept, passedStats).status, 'diagnostic-failed')
  }
})
test('the verified artifact must embed exactly the pinned Taquito and Beacon releases', () => {
  assert.deepEqual(desktopPins.maroni.embeddedSdk, {
    taquito: { version: '25.2.0', commit: 'e965b3c280d7cba0ab4556b64026719882514956' },
    beacon: { package: '@ecadlabs/beacon-wallet', version: '4.9.0-ecad' }
  })
  assert.deepEqual(desktopPins.amami.embeddedSdk, {
    taquito: { version: '25.2.0', commit: 'e965b3c280d7cba0ab4556b64026719882514956' },
    beacon: { package: '@tezos-x/octez.connect-wallet', version: '5.0.6' }
  })
  for (const wallet of desktopWalletNames) {
    const pinned = pinnedArtifact(wallet)
    assert.ok(desktopArtifactSchemas[wallet].safeParse(pinned).success)
    const { embeddedSdk, ...unverified } = pinned
    for (const artifact of [
      unverified,
      { ...pinned, embeddedSdk: { ...embeddedSdk, taquito: { ...embeddedSdk.taquito, version: '25.1.1' } } },
      { ...pinned, embeddedSdk: { ...embeddedSdk, taquito: { ...embeddedSdk.taquito, commit: 'a'.repeat(40) } } },
      { ...pinned, embeddedSdk: { ...embeddedSdk, beacon: { ...embeddedSdk.beacon, version: '4.8.5-ecad' } } },
      { ...pinned, embeddedSdk: { ...embeddedSdk, beacon: { ...embeddedSdk.beacon, package: '@airgap/beacon-wallet' } } }
    ]) {
      assert.equal(desktopArtifactSchemas[wallet].safeParse(artifact).success, false)
      const attempts = completeAttempts(wallet).map(attempt => ({ ...attempt, artifact }))
      assert.equal(desktopVerdict(wallet, attempts, passedStats).status, 'diagnostic-failed')
    }
  }
})
test('each attempt must show Beacon over a Matrix relay: four P2P pairings and wallet Matrix traffic', () => {
  const reason = 'Missing Matrix P2P transport evidence'
  for (const wallet of desktopWalletNames) {
    const relay = desktopPins[wallet].relayHosts[0]!
    const pairing = pairedOverMatrix(wallet, 4).pairings[0]!
    for (const change of [
      { transport: undefined },
      { transport: pairedOverMatrix(wallet, 3) },
      { transport: pairedOverMatrix(wallet, 5) },
      { transport: { kind: 'matrix-p2p', pairings: [pairing, pairing, pairing, { ...pairing, type: 'postmessage-pairing-request' }] } },
      { transport: { kind: 'matrix-p2p', pairings: [pairing, pairing, pairing, { ...pairing, relayServer: 'beacon-node-1.sky.papers.tech' }] } },
      // Relay discovery alone is not a Matrix session.
      { walletEndpoints: ['https://' + relay + '/_synapse/client/beacon/info'] }
    ]) {
      const attempts = completeAttempts(wallet)
      Object.assign(attempts[0]!, change)
      const result = desktopVerdict(wallet, attempts, passedStats)
      assert.equal(result.status, 'diagnostic-failed')
      assert.ok(result.reasons.includes(reason), JSON.stringify(change))
    }
    // No other transport can be claimed for a desktop wallet attempt.
    const claimed = completeAttempts(wallet).map(attempt => ({ ...attempt, transport: { ...attempt.transport, kind: 'walletconnect' } }))
    assert.equal(desktopVerdict(wallet, claimed, passedStats).status, 'diagnostic-failed')
  }
})
test('each attempt must reach a declared relay and no retired papers.tech relay', () => {
  const reason = 'Missing declared relay evidence or observed a retired papers.tech wallet relay'
  for (const endpoints of [[], ['https://example.org/'], ['https://beacon-node-1.octez.io/', 'https://beacon-node-1.sky.papers.tech/']]) {
    const attempts = completeAttempts()
    attempts[1]!.walletEndpoints = endpoints
    const result = desktopVerdict('maroni', attempts, passedStats)
    assert.equal(result.status, 'diagnostic-failed')
    assert.ok(result.reasons.includes(reason))
  }
})
