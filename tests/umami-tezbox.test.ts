import assert from 'node:assert/strict'
import { test } from 'node:test'
import forkFixture from '../fixtures/umami-fork.json' with { type: 'json' }
import { umamiTezboxNetwork as name, umamiTezboxRpc as rpcUrl } from '../lib/umami-tezbox.ts'
import { umamiTezboxVerdict } from '../scripts/umami-tezbox-verdict.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'
import { completeAttempts, passedStats } from './umami-fixture.ts'

test('Umami Tezbox verdict binds fork identity, relays, RPC evidence and receipt', () => {
  const metadata = { distribution: 'forked-linux-deb', qualifiesPublished: false }
  const { artifact: publishedArtifact, health } = completeAttempts()[0]!
  const artifact = { ...publishedArtifact, ...metadata, sourceCommit: forkFixture.sourceCommit,
    archiveSha256: forkFixture.sha256, relayHosts: forkFixture.relayHosts,
    source: 'https://github.com/dvkam/umami-v2/tree/' + forkFixture.sourceCommit }
  const runId = '72ef9086-a2d1-41d4-8c01-76f8f8663247'
  const address = 'address'
  const publicKey = 'key'
  const hash = 'operation'
  const applied = { metadata: { operation_result: { status: 'applied' } }, source: address }
  const walletRpc = '/chains/main/blocks/head/header'
  const sample = {
    ...metadata, artifact, runId, workflow: 'passed', address, publicKey,
    walletRuntimeVersion: 'Electron', consumerBrowserVersion: 'Chromium',
    walletEndpoints: ['https://' + forkFixture.relayHosts[0] + '/_matrix/client'],
    network: { name, rpcUrl, walletRpc },
    permission: { value: { address, publicKey, network: { name, rpcUrl, type: 'custom' }, scopes: ['operation_request'] } },
    requests: ['permission', 'reject-transfer', 'transfer'].map((action, index) => ({ action, requestId: String(index), responseId: String(index) })),
    rpc: [
      { client: 'umami', path: walletRpc, method: 'GET', status: 200 },
      { client: 'dapp', path: '/chains/main/chain_id', method: 'GET', status: 200 },
      { client: 'dapp', path: '/chains/main/blocks/0/hash', method: 'GET', status: 200 },
      { client: 'umami', path: '/injection/operation', method: 'POST', status: 200 }
    ],
    rejection: { code: 'ABORTED_ERROR', injectionAttempts: 0, recipientBalance: '1000000' },
    transfer: { hash, level: 80, recipientBefore: '1000000', recipientAfter: '1100000', receipt: { hash, contents: [
      { ...applied, kind: 'reveal', public_key: publicKey },
      { ...applied, kind: 'transaction', destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez) }
    ] } },
    health,
    secretScan: { status: 'passed' }, cleanupErrors: []
  }
  const verdict = (attempt: unknown) => umamiTezboxVerdict([attempt], { ...passedStats, expected: 1 }, runId, artifact)
  const missingBaseline = 'Missing reviewed ambient baseline for the Umami artifact'
  assert.deepEqual(
    umamiTezboxVerdict([sample], { ...passedStats, expected: 1 }, runId, { ...artifact, archiveSha256: 'a'.repeat(64) }),
    { status: 'failed', reasons: ['Run or artifact identity changed', missingBaseline] }
  )
  assert.deepEqual(verdict(sample), { ...metadata, status: 'workflow-passed', reasons: [] })
  for (const [invalid, reason] of [
    [{ qualifiesPublished: true }, 'Missing complete Umami Tezbox evidence'],
    [{ walletEndpoints: [...sample.walletEndpoints, 'https://relay.papers.tech/_matrix/client'] }, 'Missing fork relay evidence or observed a retired papers.tech wallet relay'],
    [{ walletEndpoints: [] }, 'Missing fork relay evidence or observed a retired papers.tech wallet relay'],
    [{ requests: sample.requests.map(request => ({ ...request, requestId: '0', responseId: '0' })) }, 'Beacon requests were not uniquely correlated'],
    [{ rpc: [...sample.rpc, sample.rpc[3]] }, 'Transfer did not match the approved operation and Tezbox balance delta'],
    [{ transfer: { ...sample.transfer, recipientAfter: '1100001' } }, 'Transfer did not match the approved operation and Tezbox balance delta']
  ] as const) {
    const result = verdict({ ...sample, ...invalid })
    assert.equal(result.status, 'failed')
    assert.ok(result.reasons.includes(reason))
  }

  const ambient = { kind: 'http', method: 'GET', url: 'https://api.mainnet.tzkt.io/v1/delegates', status: 400 }
  const withWalletFindings = (...findings: unknown[]) => ({ ...health, wallet: { ...health.wallet, status: 'degraded', findings } })
  const { distribution: _, qualifiesPublished: __, ...publishedBase } = sample
  const published = { ...publishedBase, artifact: publishedArtifact }
  const publishedVerdict = (overrides: Record<string, unknown> = {}, verified = publishedArtifact) =>
    umamiTezboxVerdict([{ ...published, ...overrides }], { ...passedStats, expected: 1 }, runId, verified)
  assert.equal(publishedVerdict().status, 'workflow-passed')
  assert.ok(publishedVerdict(metadata).reasons.includes('Published Umami artifact cannot carry fork distribution metadata'))
  assert.equal(publishedVerdict({ health: withWalletFindings(ambient) }).status, 'workflow-passed')
  assert.deepEqual(publishedVerdict({
    health: withWalletFindings(ambient, { kind: 'pageerror', message: 'No matching request found!' })
  }), { status: 'failed', reasons: ['Umami Tezbox protocol health findings'] })
  assert.ok(publishedVerdict({
    health: withWalletFindings({ kind: 'pageerror', message: 'Error while processing Beacon request' })
  }).reasons.includes('Umami Tezbox wallet request-handling or unattributed health findings'))
  assert.ok(publishedVerdict({
    health: withWalletFindings({ ...ambient, status: 429 })
  }).reasons.includes('Unbaselined Umami Tezbox ambient health findings'))
  assert.ok(publishedVerdict({
    health: { ...health, dapp: { ...health.dapp, findings: [ambient] } }
  }).reasons.includes('Umami Tezbox dApp health findings'))
  assert.ok(publishedVerdict(
    { health: withWalletFindings(ambient) }, { ...publishedArtifact, archiveSha256: 'a'.repeat(64) }
  ).reasons.includes('Run or artifact identity changed'))
})
