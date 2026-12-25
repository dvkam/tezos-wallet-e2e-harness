import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { desktopTransport, unsupportedDesktopTransports, type WalletTransport } from '../lib/desktop-transport.ts'
import { desktopWalletLabels, desktopWalletNames, isDesktopWallet } from '../lib/desktop-wallets.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'
import { kukaiMeasurement, kukaiVerdict } from './kukai-verdict.ts'
import { lifecycleVerdict } from './lifecycle-verdict.ts'
import { requestsVerdict } from './requests-verdict.ts'
import { sandboxVerdict } from './sandbox-verdict.ts'
import { shadownetVerdict } from './shadownet-verdict.ts'
import { desktopTezboxVerdict } from './desktop-tezbox-verdict.ts'
import { desktopArtifactSchemas, desktopMeasurementSchema, desktopPins, desktopVerdict } from './desktop-verdict.ts'

const line = z.string().trim().min(1).max(500)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const lane = z.enum(['stable', 'candidate'])
export const adapterWallet = z.enum(['kukai', ...desktopWalletNames])
const kukaiSourceCommit = kukaiMeasurement.shape.artifact.shape.sourceCommit
const target = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  os: z.object({ type: line, release: line, architecture: line }),
  node: line, npm: line, chromium: line, storeBrowser: line,
  graphs: z.record(lane, z.object({ manifestSha256: digest, lockSha256: digest, installedSha256: digest })),
  kukaiFilesSha256: digest,
  requests: z.enum(['optional', 'diagnostic']).optional()
}).strict()
export const releasePlan = z.object({
  harnessCommit: z.string().regex(/^[a-f0-9]{40}$/),
  sourceSha256: digest,
  adapterSourceSha256: z.record(adapterWallet, digest),
  pinnedWallet: z.object({ name: z.literal('Temple'), version: line, sha256: digest }),
  storeWallet: z.object({ name: z.literal('Temple'), version: line, extensionId: z.string().regex(/^[a-p]{32}$/) }),
  targets: z.array(target).min(1).max(8).refine(values => new Set(values.map(value => value.id)).size === values.length,
    'Duplicate release target')
}).strict()
export type ReleasePlan = z.infer<typeof releasePlan>

const workflows = [
  ['lifecycle', 3], ['store-signing', 1], ['network', 1], ['transfer', 1],
  ['shadownet-network', 1], ['shadownet-transfer', 1]
] as const
type TempleMode = (typeof workflows)[number][0] | 'requests'
type AdapterMode = 'lifecycle' | 'transfer' | 'shadownet-transfer' | 'unsupported-transport'
type Priority = 'required' | 'optional' | 'diagnostic'

export function releaseRows(plan: ReleasePlan) {
  return plan.targets.flatMap(target => lane.options.flatMap(lane => {
    const common = { harnessCommit: plan.harnessCommit, os: target.os, node: target.node, npm: target.npm, graph: target.graphs[lane] }
    const modes: ReadonlyArray<readonly [TempleMode, number]> = target.requests ? [...workflows, ['requests', 1]] : workflows
    const temple = modes.map(([mode, attempts]) => {
      const store = mode === 'store-signing'
      const priority: Priority = mode === 'requests' ? target.requests! : 'required'
      return {
        id: [target.id, lane, mode].join('/'), lane, wallet: 'temple' as const, mode, attempts, priority,
        inputs: {
          ...common, sourceSha256: plan.sourceSha256,
          browser: store ? target.storeBrowser : target.chromium,
          wallet: store ? plan.storeWallet : plan.pinnedWallet,
          distribution: store ? 'chrome-web-store' : 'pinned-unpacked'
        }
      }
    })
    const adapters = adapterWallet.options.flatMap(wallet => {
      const pin = wallet === 'kukai' ? undefined : desktopPins[wallet]
      const inputs = {
        ...common, sourceSha256: plan.adapterSourceSha256[wallet], browser: target.chromium,
        wallet: pin
          ? { name: pin.name, version: pin.version, sourceCommit: pin.sourceCommit, archiveSha256: pin.sha256 }
          : { name: 'Kukai', sourceCommit: kukaiSourceCommit.value, filesSha256: target.kukaiFilesSha256 },
        distribution: pin ? 'pinned-linux-amd64-deb' : 'production-source-build'
      }
      // A desktop wallet workflow pairs over a Matrix relay and its evidence must show that.
      const row = (name: string, mode: AdapterMode, attempts: number, priority: Priority, transport?: WalletTransport) => ({
        id: [target.id, lane, wallet, name].join('/'), lane, wallet, mode, attempts, priority, inputs, transport
      })
      const driven = (['lifecycle', 'transfer', 'shadownet-transfer'] as const).map(mode =>
        row(mode, mode, mode === 'lifecycle' ? 3 : 1, 'required', pin ? desktopTransport : undefined))
      // The transports no workflow drives are rows too, so a verdict never leaves them out. They cannot pass and do not gate.
      const undriven = !pin ? [] : (Object.keys(unsupportedDesktopTransports) as (keyof typeof unsupportedDesktopTransports)[])
        .map(transport => row(transport, 'unsupported-transport', 0, 'diagnostic', transport))
      return [...driven, ...undriven]
    })
    return [...temple, ...adapters]
  }))
}
type Row = ReturnType<typeof releaseRows>[number]

const links = z.array(line).min(1).max(12)
export const releaseEvidence = z.array(z.discriminatedUnion('status', [
  z.object({
    row: line, status: z.literal('reported'), directory: line, artifact: line.optional(),
    evidence: links, inspection: z.enum(['private', 'reviewed'])
  }).strict(),
  z.object({
    row: line, status: z.enum(['failed', 'blocked', 'unsupported', 'unrun']), reason: line,
    evidence: links.optional(), reconciliation: links.optional()
  }).strict()
])).max(208)
export type ReleaseEvidence = z.infer<typeof releaseEvidence>[number]
type Loaded = { result: unknown, graph: unknown, artifact?: unknown, kukaiManifests?: { sha256: string, contents: unknown }[] }

const healthSide = z.object({ status: z.enum(['clean', 'failed', 'degraded']), findings: z.array(z.unknown()) })
const runnerInputs = z.object({
  status: line, lane, stage: line, harnessCommit: line, sourceSha256: line,
  dirtySource: z.literal(false), os: target.shape.os, node: line, appOrigin: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/),
  stats: z.object({ expected: z.number(), unexpected: z.number(), skipped: z.number(), flaky: z.number() }),
  lifecycle: z.unknown().optional()
})
const runnerResult = runnerInputs.extend({
  scope: line, wallet: releasePlan.shape.pinnedWallet,
  lifecycleAttempts: z.unknown().optional(), requests: z.unknown().optional(),
  sandbox: z.unknown().optional(), shadownet: z.unknown().optional(),
  sandboxRun: z.uuid().optional()
})
const desktopTransferResult = runnerInputs.extend({
  wallet: z.enum(desktopWalletNames), stage: z.literal('transfer'), distribution: z.undefined().optional(),
  walletOrigin: z.undefined().optional(), qualifiesPinned: z.undefined().optional(), sandboxRun: z.uuid(),
  attempts: z.array(z.unknown()).length(1), artifact: z.unknown(), artifactAfter: z.unknown(), transfer: z.unknown()
})
const adapterResult = runnerInputs.extend({
  wallet: adapterWallet, stage: z.literal('lifecycle'), distribution: z.undefined().optional(),
  walletOrigin: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).optional(),
  qualifiesPinned: z.undefined().optional(), sandboxRun: z.undefined().optional(),
  attempts: z.array(z.unknown()).length(3), artifact: z.unknown(), artifactAfter: z.unknown()
})
const kukaiVerification = kukaiMeasurement.shape.artifact.extend({
  files: z.number().int().positive(), provenance: z.literal('clean-install-and-upstream-build')
})
const kukaiReleaseAttempt = z.object({
  wallet: z.literal('kukai'), picker: z.literal('p2p'), distribution: z.undefined().optional(),
  artifact: kukaiVerification, browserVersion: line
})
const kukaiManifest = z.object({
  kind: z.literal('production-source-build'), sourceCommit: kukaiSourceCommit,
  provenance: kukaiVerification.shape.provenance, buildNode: z.literal('v22.23.4'),
  files: z.array(z.object({ path: line, sha256: digest, bytes: z.number().int().nonnegative() }).strict()).min(1)
})
const graphResult = z.object({
  lane, manifestSha256: digest, lockSha256: digest, node: line, npm: line, architecture: line,
  browser: z.object({ actual: line }),
  packages: z.array(z.object({ path: line, name: line, version: line, resolved: line, integrity: line })).min(1)
})

export function installedGraphSha256(value: unknown): string {
  const packages = graphResult.shape.packages.parse(value)
  return createHash('sha256').update(JSON.stringify(packages.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0))).digest('hex')
}

const rpcCall = z.object({ status: z.number().int(), path: line, client: z.enum(['dapp', 'temple', 'unknown']), method: line })
const operationHash = z.string().regex(/^o[1-9A-HJ-NP-Za-km-z]{50}$/)
const applied = z.object({
  hash: operationHash, receipt: z.object({ hash: operationHash, contents: z.array(z.object({
    kind: line, metadata: z.object({ operation_result: z.object({ status: line }) })
  })).min(1) })
})
const sandboxArtifact = z.object({
  sandboxRun: z.uuid(),
  chain: z.object({ id: z.literal(sandboxChain.id), genesis: z.literal(sandboxChain.genesis) }).optional(),
  rpc: z.array(rpcCall), confirmedTransfer: applied.optional()
})

function sideHealth(values: z.infer<typeof healthSide>[]): 'clean' | 'degraded' | 'unknown' {
  if (!values.length) return 'unknown'
  return values.some(value => value.status !== 'clean' || value.findings.length) ? 'degraded' : 'clean'
}

function sortLifecycleAttempts(values: unknown) {
  if (!Array.isArray(values)) return values
  return [...values].sort((a, b) => {
    const left = typeof (a as { attempt?: unknown })?.attempt === 'number' ? (a as { attempt: number }).attempt : Number.NaN
    const right = typeof (b as { attempt?: unknown })?.attempt === 'number' ? (b as { attempt: number }).attempt : Number.NaN
    return left - right
  })
}

function normalizeLifecycleVerdict(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  return 'attempts' in record ? { ...record, attempts: sortLifecycleAttempts(record.attempts) } : record
}

function workflowEvidence(row: Extract<Row, { wallet: 'temple' }>, result: z.infer<typeof runnerResult>, artifact: unknown) {
  const mode = row.mode
  if (mode === 'lifecycle') {
    const verdict = lifecycleVerdict(artifact, result.stats, result.wallet.sha256)
    const consistent = isDeepStrictEqual(sortLifecycleAttempts(artifact), sortLifecycleAttempts(result.lifecycleAttempts)) &&
      isDeepStrictEqual(normalizeLifecycleVerdict(verdict), normalizeLifecycleVerdict(result.lifecycle))
    const parsedAttempts = Array.isArray(verdict.attempts) ? verdict.attempts : []
    const wallets = parsedAttempts.flatMap(attempt => {
      const parsed = healthSide.safeParse((attempt as { health?: { wallet?: unknown } })?.health?.wallet)
      return parsed.success ? [parsed.data] : []
    })
    const dapps = parsedAttempts.flatMap(attempt => {
      const parsed = healthSide.safeParse((attempt as { health?: { dapp?: unknown } })?.health?.dapp)
      return parsed.success ? [parsed.data] : []
    })
    return {
      protocol: verdict.workflow === 'failed' || verdict.findings.protocol.length ? 'failed' : 'passed',
      operation: 'not-applicable',
      wallet: sideHealth(wallets),
      dapp: sideHealth(dapps),
      rpc: 'not-applicable', status: verdict.status, consistent, findings: verdict.findings
    }
  }
  if (mode === 'requests') {
    const verdict = requestsVerdict(artifact)
    return {
      protocol: verdict.workflow, operation: 'not-applicable', rpc: 'not-applicable', status: verdict.status,
      consistent: isDeepStrictEqual(result.requests, verdict),
      wallet: sideHealth(verdict.health ? [verdict.health.wallet] : []), dapp: sideHealth(verdict.health ? [verdict.health.dapp] : [])
    }
  }
  if (mode === 'shadownet-network') {
    const verdict = shadownetVerdict(artifact, result.wallet.sha256)
    const rpc = verdict.network.rpc.status === 'verified' &&
      !verdict.network.calls.some(call => call.kind !== 'canceled' && (call.kind === 'unavailable' || call.status >= 400)) &&
      verdict.network.health?.rpc?.findings.length === 0 ? 'clean' : 'degraded'
    return {
      protocol: verdict.workflow, operation: 'not-applicable', rpc, status: verdict.status,
      consistent: isDeepStrictEqual(result.shadownet, verdict),
      wallet: sideHealth(verdict.health ? [verdict.health.wallet] : []), dapp: sideHealth(verdict.health ? [verdict.health.dapp] : [])
    }
  }
  if (mode !== 'network' && mode !== 'transfer') throw new Error('No qualified runner for this release row')
  const verdict = sandboxVerdict(artifact, mode, result.wallet.sha256)
  const { rpc, confirmedTransfer, chain, sandboxRun } = sandboxArtifact.parse(artifact)
  const injections = rpc.filter(call => call.path === '/injection/operation')
  const [injection] = injections
  const receiptMatches = confirmedTransfer && confirmedTransfer.hash === confirmedTransfer.receipt.hash &&
    confirmedTransfer.receipt.contents.filter(content => content.kind === 'transaction').length === 1 &&
    confirmedTransfer.receipt.contents.every(content => content.metadata.operation_result.status === 'applied')
  const operation = mode === 'network' ? injections.length || confirmedTransfer ? 'conflicting' : 'not-applicable'
    : confirmedTransfer ? receiptMatches && injections.length === 1 && injection?.status === 200 &&
        injection.client === 'temple' && injection.method === 'POST' ? 'applied' : 'conflicting'
      : injections.length ? 'unresolved' : 'not-proven'
  const rpcClean = chain && rpc.every(call => call.client !== 'unknown' && call.status >= 200 && call.status < 300) &&
    ['temple', 'dapp'].every(client => rpc.some(call => call.client === client && call.method === 'GET' && call.path === '/chains/main/chain_id'))
  return {
    protocol: verdict.workflow, operation, rpc: rpcClean ? 'clean' : 'degraded',
    consistent: sandboxRun === result.sandboxRun && isDeepStrictEqual(result.sandbox, verdict),
    status: verdict.status, wallet: sideHealth(verdict.health ? [verdict.health.wallet] : []),
    dapp: sideHealth(verdict.health ? [verdict.health.dapp] : [])
  }
}

function adapterEvidence(row: Exclude<Row, { wallet: 'temple' }>, result: z.infer<typeof adapterResult>, loaded: Loaded) {
  const raw = z.array(z.unknown()).length(3).parse(loaded.artifact)
  const wallet = row.wallet
  const verdict = wallet === 'kukai' ? kukaiVerdict(raw, result.stats) : desktopVerdict(wallet, raw, result.stats)
  const consistent = isDeepStrictEqual(sortLifecycleAttempts(raw), sortLifecycleAttempts(result.attempts)) &&
    isDeepStrictEqual(normalizeLifecycleVerdict(verdict), normalizeLifecycleVerdict(result.lifecycle))
  const stableArtifact = isDeepStrictEqual(result.artifact, result.artifactAfter)
  let provenance: boolean
  if (wallet === 'kukai') {
    const before = kukaiVerification.safeParse(result.artifact)
    const manifests = loaded.kukaiManifests
    provenance = !!result.walletOrigin && stableArtifact && before.success &&
      'filesSha256' in row.inputs.wallet && before.data.filesSha256 === row.inputs.wallet.filesSha256 &&
      manifests?.length === raw.length && raw.every((value, index) => {
        const attempt = kukaiReleaseAttempt.safeParse(value)
        const saved = manifests[index]!
        const manifest = kukaiManifest.safeParse(saved.contents)
        return attempt.success && manifest.success && isDeepStrictEqual(attempt.data.artifact, before.data) &&
          row.inputs.browser.endsWith(' ' + attempt.data.browserVersion) &&
          saved.sha256 === before.data.manifestSha256 && manifest.data.files.length === before.data.files &&
          createHash('sha256').update(JSON.stringify(manifest.data.files)).digest('hex') === before.data.filesSha256
      })
  } else {
    const before = desktopArtifactSchemas[wallet].safeParse(result.artifact)
    provenance = !result.walletOrigin && stableArtifact && before.success && row.inputs.os.type === 'Linux' && row.inputs.os.architecture === 'x64' &&
      raw.every(value => {
        const attempt = desktopMeasurementSchema.safeParse(value)
        return attempt.success && attempt.data.wallet === wallet &&
          isDeepStrictEqual(attempt.data.artifact, before.data) &&
          !!attempt.data.consumerBrowserVersion && row.inputs.browser.endsWith(' ' + attempt.data.consumerBrowserVersion)
      })
  }
  const health = raw.map(value => z.object({ health: z.object({ wallet: healthSide, dapp: healthSide }).nullish() }).parse(value).health)
    .filter(value => value != null)
  const transports = new Set(raw.map(value => z.object({ transport: z.object({ kind: z.string() }).optional() }).safeParse(value).data?.transport?.kind))
  return {
    transport: transports.size === 1 ? [...transports][0] : undefined,
    protocol: verdict.workflow, operation: 'not-applicable', rpc: 'not-applicable', status: verdict.status, consistent, provenance,
    wallet: sideHealth(health.map(value => value.wallet)), dapp: sideHealth(health.map(value => value.dapp)), findings: verdict.findings
  }
}

// A desktop wallet Tezbox transfer: one attempt on its own chain. The verdict is recomputed from the raw measurement.
const desktopTransferRaw = z.object({
  wallet: z.enum(desktopWalletNames), consumerBrowserVersion: z.string().min(1),
  transport: z.object({ kind: z.string() }),
  health: z.object({ wallet: healthSide, dapp: healthSide }),
  rpc: z.array(z.object({ client: z.string(), method: z.string(), path: z.string(), status: z.number() })),
  transfer: z.object({ hash: z.string().min(1) })
})
function desktopTransferEvidence(row: Exclude<Row, { wallet: 'temple' }>, result: z.infer<typeof desktopTransferResult>, loaded: Loaded) {
  const wallet = result.wallet
  const [raw] = z.tuple([z.unknown()]).parse(loaded.artifact)
  const verdict = desktopTezboxVerdict(wallet, [raw], result.stats, result.sandboxRun, result.artifact)
  const consistent = isDeepStrictEqual([raw], result.attempts) && isDeepStrictEqual(verdict, result.transfer)
  const before = desktopArtifactSchemas[wallet].safeParse(result.artifact)
  const parsed = desktopTransferRaw.safeParse(raw)
  const data = parsed.data
  const provenance = wallet === row.wallet && before.success && isDeepStrictEqual(result.artifact, result.artifactAfter) &&
    row.inputs.os.type === 'Linux' && row.inputs.os.architecture === 'x64' && !!data && data.wallet === wallet &&
    row.inputs.browser.endsWith(' ' + data.consumerBrowserVersion)
  const applied = verdict.status === 'workflow-passed'
  const rpcClean = !!data && data.rpc.every(call => (call.client === wallet || call.client === 'dapp') && call.status >= 200 && call.status < 300)
  return {
    protocol: applied ? 'passed' as const : 'failed' as const,
    // The Tezbox verdict passes only with one applied receipt, one wallet injection and the recipient balance delta.
    operation: applied ? 'applied' : 'not-proven', rpc: rpcClean ? 'clean' : 'degraded',
    status: verdict.status, consistent, provenance, reasons: verdict.reasons, findings: undefined,
    transport: data?.transport.kind,
    wallet: sideHealth(data ? [data.health.wallet] : []), dapp: sideHealth(data ? [data.health.dapp] : []),
    hash: applied ? data?.transfer.hash : undefined
  }
}

const unsupportedReason = {
  'store-signing': 'Store/default-picker qualification needs a genuine Store-installation runner (#13)',
  'shadownet-transfer': 'Live transfer qualification needs the bounded transfer and reconciliation runner (#10)'
}

export function releaseStatus(rows: ReadonlyArray<{ priority: Row['priority'], status: string }>) {
  return rows.some(row => row.priority === 'required') &&
    rows.every(row => row.priority !== 'required' || row.status === 'passed') ? 'passed' : 'not-green'
}

type RowResult = Row & {
  status: 'passed' | 'failed' | 'blocked' | 'unsupported' | 'unrun'
  evidence: string[]
  reasons: string[]
  reconciliation?: string[]
  directory?: string
  artifact?: string
  inspection?: 'private' | 'reviewed'
  dimensions?: ReturnType<typeof workflowEvidence> | ReturnType<typeof adapterEvidence> | ReturnType<typeof desktopTransferEvidence>
  sandboxRun?: string
  hash?: string
}

export function releaseVerdict(plan: ReleasePlan, evidence: ReleaseEvidence[], load: (entry: Extract<ReleaseEvidence, { status: 'reported' }>) => Loaded) {
  const rows = releaseRows(releasePlan.parse(plan))
  const entries = new Map<string, ReleaseEvidence>()
  for (const entry of releaseEvidence.parse(evidence)) {
    if (!rows.some(row => row.id === entry.row) || entries.has(entry.row)) throw new Error('Unknown or duplicate release row: ' + entry.row)
    entries.set(entry.row, entry)
  }
  const directories = new Map<string, number>()
  const runs = new Map<string, number>()
  const results = rows.map((row): RowResult => {
    const entry = entries.get(row.id)
    const reasons: string[] = []
    const detail = { ...row, evidence: entry?.evidence ?? [] }
    const undriven = 'transport' in row && row.transport && row.transport !== desktopTransport ? row.transport : undefined
    if (row.mode === 'unsupported-transport' || undriven) {
      // No workflow drives this transport, so no manifest entry can change the row.
      const reason = undriven ? unsupportedDesktopTransports[undriven] : 'No workflow drives this transport'
      return { ...detail, status: 'unsupported', reasons: [reason], reconciliation: [] }
    }
    if (entry?.status !== 'reported') {
      return { ...detail, status: entry?.status ?? 'unrun', reasons: [entry?.reason ?? 'No report supplied'],
        reconciliation: entry?.reconciliation ?? [] }
    }
    const recorded = { ...detail, directory: entry.directory, artifact: entry.artifact, inspection: entry.inspection, reasons }
    const desktopRow = row.wallet !== 'temple' && isDesktopWallet(row.wallet)
    if (row.wallet !== 'temple' && row.mode !== 'lifecycle' && !(desktopRow && row.mode === 'transfer')) {
      const reason = row.wallet === 'kukai'
        ? row.mode === 'transfer'
          ? 'The Kukai Tezbox source variant does not qualify the pinned production build (#21)'
          : 'No bounded Shadownet runner for pinned Kukai (#21)'
        : 'No bounded Shadownet transfer runner exists for ' + desktopWalletLabels[row.wallet]
      return { ...recorded, status: 'blocked', reasons: [reason] }
    }
    if (row.mode === 'store-signing' || row.mode === 'shadownet-transfer') {
      return { ...recorded, status: 'blocked', reasons: [unsupportedReason[row.mode]] }
    }
    try {
      const loaded = load(entry)
      const desktopTransfer = row.wallet !== 'temple' && row.mode === 'transfer' ? desktopTransferResult.parse(loaded.result) : undefined
      const adapter = row.wallet === 'temple' || desktopTransfer ? undefined : adapterResult.parse(loaded.result)
      const temple = row.wallet === 'temple' ? runnerResult.parse(loaded.result) : undefined
      const result = desktopTransfer ?? adapter ?? temple!
      const graph = graphResult.parse(loaded.graph)
      const expected = row.inputs
      const matchesRow = row.lane === result.lane && row.lane === graph.lane &&
        (desktopTransfer ? desktopTransfer.wallet === row.wallet : adapter ? adapter.wallet === row.wallet : temple?.scope === 'Temple ' + row.mode &&
          isDeepStrictEqual(temple.wallet, expected.wallet)) && result.stage === row.mode &&
        result.harnessCommit === expected.harnessCommit && result.sourceSha256 === expected.sourceSha256 &&
        JSON.stringify(result.os) === JSON.stringify(expected.os) && result.node === expected.node && graph.node === expected.node &&
        graph.npm === expected.npm && graph.architecture === expected.os.architecture && graph.browser.actual === expected.browser &&
        graph.lockSha256 === expected.graph.lockSha256 &&
        graph.manifestSha256 === expected.graph.manifestSha256 && installedGraphSha256(graph.packages) === expected.graph.installedSha256
      if (matchesRow) directories.set(entry.directory, (directories.get(entry.directory) ?? 0) + 1)
      else reasons.push('Runner inputs do not match the declared local row')
      const { expected: count, unexpected, skipped, flaky } = result.stats
      if (count !== row.attempts || unexpected !== 0 || skipped !== 0 || flaky !== 0) {
        reasons.push('Expected all attempts to pass with zero skips or retries')
      }
      const sandboxRun = temple?.sandboxRun ?? desktopTransfer?.sandboxRun
      if ((temple && (row.mode === 'network' || row.mode === 'transfer')) || desktopTransfer) {
        if (!sandboxRun) reasons.push('Missing fresh Tezbox run identity')
        else if (matchesRow) runs.set(sandboxRun, (runs.get(sandboxRun) ?? 0) + 1)
      }
      const transferred = row.wallet !== 'temple' && desktopTransfer ? desktopTransferEvidence(row, desktopTransfer, loaded) : undefined
      const dimensions = transferred ?? (row.wallet === 'temple' ? workflowEvidence(row, temple!, loaded.artifact) : adapterEvidence(row, adapter!, loaded))
      // A row is for one transport. Evidence gathered over another, or with none recorded, cannot fill it.
      if ('transport' in row && row.transport && (!('transport' in dimensions) || dimensions.transport !== row.transport)) {
        reasons.push('Evidence does not show the ' + row.transport + ' transport')
      }
      if ('provenance' in dimensions && !dimensions.provenance) reasons.push('Raw artifact provenance does not match the declared wallet')
      if (!dimensions.consistent) reasons.push('Runner verdict disagrees with its artifact')
      if (dimensions.status !== 'workflow-passed' || result.status !== dimensions.status) reasons.push('Runner did not report a clean workflow pass')
      if (dimensions.findings && !dimensions.findings.baselineMatched) reasons.push('No ambient baseline matches the wallet artifact')
      if (dimensions.rpc === 'degraded') reasons.push('RPC evidence is missing or degraded')
      if (['conflicting', 'unresolved', 'not-proven'].includes(dimensions.operation)) reasons.push('Operation evidence is ' + dimensions.operation)
      const hash = row.mode !== 'transfer' ? undefined
        : transferred ? transferred.hash : sandboxArtifact.parse(loaded.artifact).confirmedTransfer?.hash
      return { ...recorded, status: reasons.length ? 'failed' : 'passed', dimensions, sandboxRun, hash }
    } catch (error) {
      reasons.push(error instanceof z.ZodError ? 'Missing or malformed runner evidence' : String(error))
      return { ...recorded, status: 'failed' }
    }
  }).map(result => {
    if (result.directory && (directories.get(result.directory) ?? 0) > 1) result.reasons.push('Runner report reused across rows')
    if (result.sandboxRun && (runs.get(result.sandboxRun) ?? 0) > 1) result.reasons.push('Tezbox run reused across rows')
    if (result.status === 'passed' && result.reasons.length) result.status = 'failed'
    return result
  })
  return { status: releaseStatus(results), rows: results }
}
