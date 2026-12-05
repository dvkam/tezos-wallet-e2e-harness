import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { NetworkType } from '@ecadlabs/beacon-types'
import { kukaiTezboxKind } from '../lib/kukai-tezbox.mjs'
import { kukaiTezboxVerdict } from '../scripts/kukai-tezbox-verdict.ts'
import { createKukaiTezboxApi } from '../src/kukai-tezbox-ui.ts'
import { createP2PPairing } from '../src/p2p-pairing.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'

test('Kukai Tezbox dApp only enables one approval after a rejected control', async () => {
  let attempts = 0
  const api = createKukaiTezboxApi({
    async permission() { return { address: 'sender', publicKey: 'key', network: { type: 'custom' as NetworkType }, scopes: [] } },
    async transfer() {
      if (++attempts === 1) throw { errorType: 'ABORTED_ERROR' }
      return 'hash'
    }
  }, createP2PPairing())
  await assert.rejects(api.invoke('transfer'), /unavailable/)
  await api.invoke('permission')
  await assert.rejects(api.invoke('transfer'), /unavailable/)
  await api.invoke('reject-transfer')
  const approval = api.invoke('transfer')
  await assert.rejects(api.invoke('transfer'), /unavailable/)
  await approval
  assert.deepEqual(api.getState().result, { action: 'transfer', status: 'passed', value: 'hash' })
  await assert.rejects(api.invoke('transfer'), /unavailable/)
  assert.equal(attempts, 2)
})

test('an applied Kukai variant transfer stays separate from health and never qualifies the pin', () => {
  const runId = '2ee34e28-e8aa-4ed4-b0ce-a19eb54cf5bf'
  const stats = { expected: 1, unexpected: 0, skipped: 0, flaky: 0 }
  const clean = { status: 'clean', findings: [] }
  const metadata = { operation_result: { status: 'applied' } }
  const attempt = {
    distribution: kukaiTezboxKind, qualifiesPinned: false, runId, workflow: 'passed',
    address: 'sender', chain: { id: sandboxChain.id, genesis: sandboxChain.genesis },
    proofs: ['permission', 'reject-transfer', 'transfer'].flatMap(action => ['dapp', 'kukai'].flatMap(client => [
      { action, client, path: '/chains/main/chain_id', value: sandboxChain.id },
      { action, client, path: '/chains/main/blocks/0/hash', value: sandboxChain.genesis }
    ])),
    rpc: [{ client: 'kukai', method: 'POST', path: '/injection/operation', status: 200 }],
    rejection: { code: 'ABORTED_ERROR', injectionAttempts: 0 },
    transfer: {
      hash: 'hash', level: 6, recipientBefore: '50000000000', recipientAfter: '50000100000',
      receipt: { hash: 'hash', contents: [
        { kind: 'reveal', source: 'sender', public_key: 'key', metadata },
        { kind: 'transaction', source: 'sender', destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez), metadata }
      ] }
    },
    health: { wallet: clean, dapp: clean, rpc: clean, unattributed: [] },
    secretScan: { status: 'passed' }
  }
  const good = kukaiTezboxVerdict([attempt], stats, runId)
  assert.equal(good.status, 'workflow-passed')
  assert.equal(good.qualifiesPinned, false)
  assert.equal(good.transferStatus, 'applied')
  const findings = { ...attempt, health: { ...attempt.health, wallet: { status: 'degraded', findings: ['relay'] } } }
  const diagnostic = kukaiTezboxVerdict([findings], stats, runId)
  assert.equal(diagnostic.status, 'workflow-passed-with-health-findings')
  assert.equal(diagnostic.transferStatus, 'applied')
  assert.equal(kukaiTezboxVerdict([{ ...attempt, distribution: 'pinned' }], stats, runId).transferStatus, 'not-proven')
  assert.equal(kukaiTezboxVerdict([attempt], { ...stats, flaky: 1 }, runId).transferStatus, 'not-proven')
  assert.equal(kukaiTezboxVerdict([{ ...attempt, proofs: attempt.proofs.slice(1) }], stats, runId).transferStatus, 'not-proven')
  assert.equal(kukaiTezboxVerdict([{ ...attempt, rpc: [...attempt.rpc, ...attempt.rpc] }], stats, runId).transferStatus, 'not-proven')
  assert.equal(kukaiTezboxVerdict([{ ...attempt, transfer: { ...attempt.transfer, recipientAfter: '0' } }], stats, runId).transferStatus, 'not-proven')
})
