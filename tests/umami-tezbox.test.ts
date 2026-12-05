import assert from 'node:assert/strict'
import { test } from 'node:test'
import forkFixture from '../fixtures/umami-fork.json' with { type: 'json' }
import { umamiTezboxNetwork as name, umamiTezboxRpc as rpcUrl } from '../lib/umami-tezbox.ts'
import { umamiTezboxVerdict } from '../scripts/umami-tezbox-verdict.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'
import { completeAttempts, passedStats } from './umami-fixture.ts'

test('Umami Tezbox verdict binds fork identity, relays, RPC evidence and receipt', () => {
  const metadata = { distribution: 'forked-linux-deb', qualifiesPublished: false }
  const artifact = { ...completeAttempts()[0]!.artifact, ...metadata, sourceCommit: forkFixture.sourceCommit,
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
    health: { dapp: { status: 'clean' }, wallet: { status: 'degraded' } },
    secretScan: { status: 'passed' }, cleanupErrors: []
  }
  const verdict = (attempt: unknown) => umamiTezboxVerdict([attempt], { ...passedStats, expected: 1 }, runId, artifact)
  assert.deepEqual(verdict(sample), { ...metadata, status: 'workflow-passed', reasons: [] })
  for (const invalid of [
    { qualifiesPublished: true },
    { walletEndpoints: [...sample.walletEndpoints, 'https://relay.papers.tech/_matrix/client'] },
    { walletEndpoints: [] },
    { requests: sample.requests.map(request => ({ ...request, requestId: '0', responseId: '0' })) },
    { rpc: [...sample.rpc, sample.rpc[3]] },
    { transfer: { ...sample.transfer, recipientAfter: '1100001' } }
  ]) {
    assert.equal(verdict({ ...sample, ...invalid }).status, 'failed')
  }
})
