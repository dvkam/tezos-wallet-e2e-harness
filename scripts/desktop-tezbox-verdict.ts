import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { desktopTezboxNetwork, desktopTezboxRpc, tezboxTlsHost } from '../lib/desktop-tezbox.ts'
import { desktopWalletLabels, desktopWalletNames, type DesktopWalletName } from '../lib/desktop-wallets.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'
import { classifyLifecycleFindings } from './ambient-findings.ts'
import {
  declaredRelayObserved, desktopArtifactSchema, desktopArtifactSchemas, desktopPins, matrixP2pObserved, transportSchema
} from './desktop-verdict.ts'
import { healthEvidenceSchema } from './verdict-core.ts'

const mutez = z.string().regex(/^\d+$/)
export const desktopTezboxReceipt = z.object({
  hash: z.string().min(1),
  contents: z.tuple([
    z.object({ kind: z.literal('reveal'), source: z.string(), public_key: z.string(),
      metadata: z.object({ operation_result: z.object({ status: z.literal('applied') }) }) }),
    z.object({ kind: z.literal('transaction'), source: z.string(), destination: z.literal(sandboxChain.recipient),
      amount: z.literal(String(sandboxChain.amountMutez)),
      metadata: z.object({ operation_result: z.object({ status: z.literal('applied') }) }) })
  ])
})
const evidence = z.object({
  runId: z.uuid(),
  wallet: z.enum(desktopWalletNames),
  workflow: z.literal('passed'),
  address: z.string().min(1),
  publicKey: z.string().min(1),
  artifact: desktopArtifactSchema,
  walletRuntimeVersion: z.string().min(1),
  consumerBrowserVersion: z.string().min(1),
  walletEndpoints: z.array(z.string()),
  transport: transportSchema,
  // Where the wallet's HTTPS requests for the Tezbox host name were sent. The port is never a privileged one.
  httpsProxy: z.strictObject({ host: z.literal(tezboxTlsHost), address: z.literal('127.0.0.1'), port: z.number().int().min(1024).max(65535) }),
  network: z.object({ name: z.literal(desktopTezboxNetwork), rpcUrl: z.string().min(1), walletRpc: z.string().startsWith('/chains/main/') }),
  permission: z.object({ value: z.object({
    address: z.string(), publicKey: z.string(),
    network: z.object({ type: z.literal('custom'), name: z.literal(desktopTezboxNetwork), rpcUrl: z.string().min(1) }),
    scopes: z.tuple([z.literal('operation_request')])
  }) }),
  requests: z.array(z.object({ action: z.string(), requestId: z.string().min(1), responseId: z.string().min(1) })),
  rpc: z.array(z.object({ client: z.string(), method: z.string(), path: z.string(), status: z.number() })),
  rejection: z.object({ code: z.string(), injectionAttempts: z.literal(0), recipientBalance: mutez }),
  transfer: z.object({ hash: z.string(), level: z.number().int().positive(), receipt: desktopTezboxReceipt, recipientBefore: mutez, recipientAfter: mutez }),
  health: healthEvidenceSchema,
  secretScan: z.object({ status: z.literal('passed') }),
  cleanupErrors: z.tuple([])
})

export function desktopTezboxVerdict(wallet: DesktopWalletName, attempts: unknown, stats: unknown, runId: string, artifact: unknown) {
  const label = desktopWalletLabels[wallet]
  const rpcUrl = desktopTezboxRpc(wallet)
  const parsed = z.tuple([evidence]).safeParse(attempts)
  const reasons: string[] = []
  const data = parsed.data?.[0]
  const verified = desktopArtifactSchemas[wallet].safeParse(artifact).data
  if (!z.object({ expected: z.literal(1), unexpected: z.literal(0), skipped: z.literal(0), flaky: z.literal(0) }).safeParse(stats).success) {
    reasons.push('Expected one passing Playwright attempt without retries')
  }
  if (!data) reasons.push('Missing complete ' + label + ' Tezbox evidence')
  else {
    if (data.wallet !== wallet || !verified) reasons.push('Evidence or artifact does not belong to ' + label)
    if (data.runId !== runId || !isDeepStrictEqual(data.artifact, artifact)) reasons.push('Run or artifact identity changed')
    if (data.network.rpcUrl !== rpcUrl || data.permission.value.network.rpcUrl !== rpcUrl) reasons.push('Wallet or permission network is not the ' + label + ' Tezbox RPC')
    const { health } = data
    const findings = classifyLifecycleFindings(wallet, [verified?.archiveSha256, data.artifact.archiveSha256], [{ attempt: 0, health }])
    if (!findings.baselineMatched) reasons.push('Missing reviewed ambient baseline for the ' + label + ' artifact')
    if (health.dapp.status !== 'clean' || findings.dapp.length) reasons.push(label + ' Tezbox dApp health findings')
    if (health.wallet.status === 'failed' || (health.wallet.status === 'clean') !== (health.wallet.findings.length === 0)) {
      reasons.push(label + ' Tezbox wallet health status failed or disagrees with findings')
    }
    if (findings.protocol.length) reasons.push(label + ' Tezbox protocol health findings')
    if (findings.walletRequestHandling.length) reasons.push(label + ' Tezbox wallet request-handling or unattributed health findings')
    if (findings.ambientService.some(finding => !finding.baselined)) reasons.push('Unbaselined ' + label + ' Tezbox ambient health findings')
    if (!declaredRelayObserved(data.artifact, data.walletEndpoints)) {
      reasons.push('Missing declared relay evidence or observed a retired papers.tech wallet relay')
    }
    if (!matrixP2pObserved(data.artifact, data.transport, data.walletEndpoints, 1)) {
      reasons.push('Missing Matrix P2P transport evidence')
    }
    if (data.rejection.code !== desktopPins[wallet].rejection.operation.errorCode) {
      reasons.push('Rejection outcome differs from the behaviour declared in the ' + wallet + ' pin')
    }
    if (data.requests.map(item => item.action).join(',') !== 'permission,reject-transfer,transfer' ||
        new Set(data.requests.map(item => item.requestId)).size !== 3 ||
        data.requests.some(item => item.requestId !== item.responseId)) reasons.push('Beacon requests were not uniquely correlated')
    const hasRead = (client: string, path: string) => data.rpc.some(call => call.client === client && call.path === path && call.method === 'GET' && call.status === 200)
    if (!hasRead(wallet, data.network.walletRpc) || !hasRead('dapp', '/chains/main/chain_id') || !hasRead('dapp', '/chains/main/blocks/0/hash')) {
      reasons.push('Missing successful wallet or dApp Tezbox RPC')
    }
    const injections = data.rpc.filter(call => call.path === '/injection/operation' && call.method !== 'OPTIONS')
    const { transfer, permission: { value } } = data
    const [reveal, transaction] = transfer.receipt.contents
    if (!isDeepStrictEqual(injections, [{ client: wallet, method: 'POST', path: '/injection/operation', status: 200 }]) ||
        value.address !== data.address || value.publicKey !== data.publicKey ||
        transfer.hash !== transfer.receipt.hash || reveal.source !== data.address || reveal.public_key !== data.publicKey ||
        transaction.source !== data.address || BigInt(transfer.recipientAfter) - BigInt(transfer.recipientBefore) !== BigInt(sandboxChain.amountMutez)) {
      reasons.push('Transfer did not match the approved operation and Tezbox balance delta')
    }
  }
  return { status: reasons.length ? 'failed' as const : 'workflow-passed' as const, reasons }
}
