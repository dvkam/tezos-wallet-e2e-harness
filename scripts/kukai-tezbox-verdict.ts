import { z } from 'zod'
import { kukaiTezboxKind } from '../lib/kukai-tezbox.mjs'
import { sandboxChain } from '../src/sandbox-chain.ts'

const healthPart = z.object({ status: z.enum(['clean', 'failed', 'degraded']), findings: z.array(z.unknown()) })
const injectionPath = '/injection/operation'
const content = z.object({
  source: z.string(),
  metadata: z.object({ operation_result: z.object({ status: z.literal('applied') }) })
})
const balance = z.string().regex(/^\d+$/)
const transfer = z.object({
  hash: z.string().min(1), level: z.number().int().positive(),
  receipt: z.object({ hash: z.string(), contents: z.tuple([
    content.extend({ kind: z.literal('reveal'), public_key: z.string().min(1) }),
    content.extend({ kind: z.literal('transaction'), destination: z.literal(sandboxChain.recipient), amount: z.literal(String(sandboxChain.amountMutez)) })
  ]) }),
  recipientBefore: balance, recipientAfter: balance
})
const evidence = z.object({
  distribution: z.literal(kukaiTezboxKind),
  qualifiesPinned: z.literal(false),
  runId: z.string().uuid(),
  workflow: z.literal('passed'),
  rejection: z.object({ code: z.literal('ABORTED_ERROR'), injectionAttempts: z.literal(0) }),
  address: z.string().min(1),
  chain: z.object({ id: z.literal(sandboxChain.id), genesis: z.literal(sandboxChain.genesis) }),
  proofs: z.array(z.object({ action: z.string(), client: z.string(), path: z.string(), value: z.string() })),
  transfer,
  rpc: z.array(z.object({ client: z.string(), method: z.string(), path: z.string(), status: z.number() })),
  health: z.object({ wallet: healthPart, dapp: healthPart, rpc: healthPart, unattributed: z.array(z.unknown()) }).passthrough(),
  secretScan: z.object({ status: z.literal('passed') })
})

export function kukaiTezboxVerdict(attempts: unknown[], stats: unknown, runId: string) {
  const base = { distribution: kukaiTezboxKind, qualifiesPinned: false }
  const failed = { ...base, status: 'diagnostic-failed', transferStatus: 'not-proven' }
  const results = z.object({ expected: z.literal(1), unexpected: z.literal(0), flaky: z.literal(0), skipped: z.literal(0) })
  const result = evidence.safeParse(attempts[0])
  if (attempts.length !== 1 || !results.safeParse(stats).success || !result.success || result.data.runId !== runId) {
    return failed
  }
  const { address, transfer, rejection, health, proofs, rpc } = result.data
  const expectedProofs = ['permission', 'reject-transfer', 'transfer'].flatMap(action => ['dapp', 'kukai'].flatMap(client => [
    { action, client, path: '/chains/main/chain_id', value: sandboxChain.id },
    { action, client, path: '/chains/main/blocks/0/hash', value: sandboxChain.genesis }
  ]))
  const injections = rpc.filter(call => call.path === injectionPath)
  const [injection] = injections
  if (proofs.length !== expectedProofs.length || expectedProofs.some(expected => !proofs.some(proof =>
    proof.action === expected.action && proof.client === expected.client && proof.path === expected.path && proof.value === expected.value
  )) || injections.length !== 1 || injection?.client !== 'kukai' || injection.method !== 'POST' ||
    injection.status !== 200 || transfer.receipt.hash !== transfer.hash ||
    transfer.receipt.contents.some(operation => operation.source !== address) ||
    BigInt(transfer.recipientAfter) - BigInt(transfer.recipientBefore) !== BigInt(sandboxChain.amountMutez)) return failed
  const clean = [health.wallet, health.dapp, health.rpc].every(part => part.status === 'clean' && part.findings.length === 0) &&
    health.unattributed.length === 0
  return { ...base, status: clean ? 'workflow-passed' : 'workflow-passed-with-health-findings',
    transferStatus: 'applied', transfer, rejection, health }
}
