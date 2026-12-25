import assert from 'node:assert/strict'
import { test } from 'node:test'
import { desktopTezboxNetwork as name, desktopTezboxRpc } from '../lib/desktop-tezbox.ts'
import { desktopWalletLabels, desktopWalletNames } from '../lib/desktop-wallets.ts'
import { desktopTezboxVerdict } from '../scripts/desktop-tezbox-verdict.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'
import { completeAttempts, pairedOverMatrix, passedStats, pinnedArtifact } from './desktop-fixture.ts'

const runId = '72ef9086-a2d1-41d4-8c01-76f8f8663247'
const stats = { ...passedStats, expected: 1 }

function evidence(wallet: (typeof desktopWalletNames)[number]) {
  const artifact = pinnedArtifact(wallet)
  const { health } = completeAttempts(wallet)[0]!
  const rpcUrl = desktopTezboxRpc(wallet)
  const address = 'address'
  const publicKey = 'key'
  const hash = 'operation'
  const applied = { metadata: { operation_result: { status: 'applied' } }, source: address }
  const walletRpc = '/chains/main/blocks/head/header'
  const sample = {
    wallet: wallet as string, artifact, runId, workflow: 'passed', address, publicKey,
    walletRuntimeVersion: 'Electron', consumerBrowserVersion: 'Chromium',
    walletEndpoints: ['https://' + artifact.relayHosts[0] + '/_matrix/client/r0/sync'],
    httpsProxy: { host: 'tezbox.test', address: '127.0.0.1', port: 41234 },
    transport: pairedOverMatrix(wallet, 1),
    network: { name, rpcUrl, walletRpc },
    permission: { value: { address, publicKey, network: { name, rpcUrl, type: 'custom' }, scopes: ['operation_request'] } },
    requests: ['permission', 'reject-transfer', 'transfer'].map((action, index) => ({ action, requestId: String(index), responseId: String(index) })),
    rpc: [
      { client: wallet as string, path: walletRpc, method: 'GET', status: 200 },
      { client: 'dapp', path: '/chains/main/chain_id', method: 'GET', status: 200 },
      { client: 'dapp', path: '/chains/main/blocks/0/hash', method: 'GET', status: 200 },
      { client: wallet as string, path: '/injection/operation', method: 'POST', status: 200 }
    ],
    rejection: { code: 'ABORTED_ERROR', injectionAttempts: 0, recipientBalance: '1000000' },
    transfer: { hash, level: 80, recipientBefore: '1000000', recipientAfter: '1100000', receipt: { hash, contents: [
      { ...applied, kind: 'reveal', public_key: publicKey },
      { ...applied, kind: 'transaction', destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez) }
    ] } },
    health,
    secretScan: { status: 'passed' }, cleanupErrors: []
  }
  return { artifact, health, sample }
}

test('the Maroni Tezbox verdict binds wallet identity, relays, RPC evidence and receipt', () => {
  const { artifact, health, sample } = evidence('maroni')
  const verdict = (attempt: unknown, verified: unknown = artifact) => desktopTezboxVerdict('maroni', [attempt], stats, runId, verified)
  assert.deepEqual(verdict(sample), { status: 'workflow-passed', reasons: [] })
  const relay = 'Missing declared relay evidence or observed a retired papers.tech wallet relay'
  const transfer = 'Transfer did not match the approved operation and Tezbox balance delta'
  const transport = 'Missing Matrix P2P transport evidence'
  for (const [invalid, reason] of [
    [{ wallet: 'umami' }, 'Missing complete Maroni Tezbox evidence'],
    [{ artifact: { ...artifact, distribution: 'forked-linux-deb', qualifiesPublished: false } }, 'Missing complete Maroni Tezbox evidence'],
    [{ walletEndpoints: [...sample.walletEndpoints, 'https://relay.papers.tech/_matrix/client/r0/sync'] }, relay],
    [{ transport: undefined }, 'Missing complete Maroni Tezbox evidence'],
    [{ transport: { ...sample.transport, kind: 'walletconnect' } }, 'Missing complete Maroni Tezbox evidence'],
    [{ transport: { ...sample.transport, pairings: [] } }, transport],
    [{ transport: pairedOverMatrix('maroni', 2) }, transport],
    [{ transport: { ...sample.transport, pairings: [{ ...sample.transport.pairings[0]!, type: 'walletconnect-pairing-request' }] } }, transport],
    [{ transport: { ...sample.transport, pairings: [{ ...sample.transport.pairings[0]!, relayServer: 'relay.example.org' }] } }, transport],
    [{ walletEndpoints: ['https://' + artifact.relayHosts[0] + '/_synapse/client/beacon/info'] }, transport],
    [{ walletEndpoints: [] }, relay],
    [{ network: { ...sample.network, rpcUrl: desktopTezboxRpc('amami') } }, 'Wallet or permission network is not the Maroni Tezbox RPC'],
    [{ rejection: { ...sample.rejection, code: 'NOT_GRANTED_ERROR' } }, 'Rejection outcome differs from the behaviour declared in the maroni pin'],
    [{ httpsProxy: { ...sample.httpsProxy, port: 443 } }, 'Missing complete Maroni Tezbox evidence'],
    [{ httpsProxy: { ...sample.httpsProxy, address: '0.0.0.0' } }, 'Missing complete Maroni Tezbox evidence'],
    [{ httpsProxy: undefined }, 'Missing complete Maroni Tezbox evidence'],
    [{ requests: sample.requests.map(request => ({ ...request, requestId: '0', responseId: '0' })) }, 'Beacon requests were not uniquely correlated'],
    [{ rpc: sample.rpc.map(call => ({ ...call, client: call.client === 'maroni' ? 'amami' : call.client })) }, 'Missing successful wallet or dApp Tezbox RPC'],
    [{ rpc: [...sample.rpc, sample.rpc[3]] }, transfer],
    [{ transfer: { ...sample.transfer, recipientAfter: '1100001' } }, transfer]
  ] as const) {
    const result = verdict({ ...sample, ...invalid })
    assert.equal(result.status, 'failed')
    assert.ok(result.reasons.includes(reason), reason + ' not in ' + JSON.stringify(result.reasons))
  }

  const ambient = { kind: 'http', method: 'GET', url: 'https://api.mainnet.tzkt.io/v1/delegates', status: 400 }
  const withWalletFindings = (...findings: unknown[]) => ({ ...health, wallet: { ...health.wallet, status: 'degraded', findings } })
  assert.deepEqual(verdict({
    ...sample, health: withWalletFindings({ kind: 'pageerror', message: 'No matching request found!' })
  }), { status: 'failed', reasons: ['Maroni Tezbox protocol health findings'] })
  assert.ok(verdict({
    ...sample, health: withWalletFindings({ kind: 'pageerror', message: 'Error while processing Beacon request' })
  }).reasons.includes('Maroni Tezbox wallet request-handling or unattributed health findings'))
  assert.ok(verdict({ ...sample, health: withWalletFindings(ambient) }).reasons.includes('Unbaselined Maroni Tezbox ambient health findings'))
  assert.ok(verdict({
    ...sample, health: { ...health, dapp: { ...health.dapp, findings: [ambient] } }
  }).reasons.includes('Maroni Tezbox dApp health findings'))
  assert.deepEqual(verdict(sample, { ...artifact, archiveSha256: 'a'.repeat(64) }).reasons, [
    'Evidence or artifact does not belong to Maroni', 'Run or artifact identity changed',
    'Missing reviewed ambient baseline for the Maroni artifact'
  ])
})

test('complete Amami Tezbox evidence passes, and an Amami request-handling finding still fails it', () => {
  const { artifact, health, sample } = evidence('amami')
  assert.deepEqual(desktopTezboxVerdict('amami', [sample], stats, runId, artifact), { status: 'workflow-passed', reasons: [] })
  // The refused second room invite that Amami 0.20.0 produces is a POST, so no baseline rule can cover it.
  const invite = { kind: 'http', method: 'POST', status: 403, url: 'https://beacon-node-5.octez.io/_matrix/client/r0/rooms/!room%3Abeacon-node-5.octez.io/invite' }
  const degraded = { ...health, wallet: { ...health.wallet, status: 'degraded', findings: [invite] } }
  assert.deepEqual(desktopTezboxVerdict('amami', [{ ...sample, health: degraded }], stats, runId, artifact),
    { status: 'failed', reasons: ['Amami Tezbox wallet request-handling or unattributed health findings'] })
})

test('Tezbox evidence from one desktop wallet cannot qualify another', () => {
  for (const wallet of desktopWalletNames) {
    const other = desktopWalletNames.find(candidate => candidate !== wallet)!
    const { artifact, sample } = evidence(wallet)
    const result = desktopTezboxVerdict(other, [sample], stats, runId, artifact)
    assert.equal(result.status, 'failed')
    assert.ok(result.reasons.includes('Evidence or artifact does not belong to ' + desktopWalletLabels[other]))
    assert.ok(result.reasons.includes('Wallet or permission network is not the ' + desktopWalletLabels[other] + ' Tezbox RPC'))
  }
})
