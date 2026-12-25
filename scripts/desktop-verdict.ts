import { z } from 'zod'
import fixture from '../fixtures/account.json' with { type: 'json' }
import amamiFixture from '../fixtures/amami.json' with { type: 'json' }
import maroniFixture from '../fixtures/maroni.json' with { type: 'json' }
import { desktopTransport } from '../lib/desktop-transport.ts'
import { desktopWalletNames, type DesktopWalletName } from '../lib/desktop-wallets.ts'
import {
  evaluateWalletVerdict,
  michelineSigningTypeCheck,
  stepResultSchema,
  type WalletVerdictSpec
} from './verdict-core.ts'

export const desktopSteps = Object.freeze([
  'onboarded public test account',
  'permission rejected; account remains absent',
  'permission recovery; exact independent identity',
  'authorized account survives reload',
  'signature verified; changed-payload negative control rejected',
  'disconnect clears account across reload',
  'permission recovery after disconnect; exact independent identity',
  'signing rejected; wallet revokes connection as declared',
  'permission recovery after signing rejection; exact independent identity and signature'
])

// What the wallet does when the user closes a request dialog, as read from the pinned source and observed in runs.
// The workflows support exactly these outcomes. A wallet that behaves otherwise needs its own workflow steps.
const rejectionSchema = z.strictObject({
  permission: z.strictObject({ errorCode: z.literal('NOT_GRANTED_ERROR') }),
  signing: z.strictObject({ errorCode: z.literal('ABORTED_ERROR'), connection: z.literal('revoked') }),
  operation: z.strictObject({ errorCode: z.literal('ABORTED_ERROR'), connection: z.literal('kept') }),
  source: z.string().startsWith('https://github.com/')
})
// The SDK releases built into the packaged wallet. scripts/desktop_artifact.py reads them out of the app archive.
const embeddedSdkSchema = z.strictObject({
  taquito: z.strictObject({ version: z.string().min(1), commit: z.string().regex(/^[a-f0-9]{40}$/) }),
  beacon: z.strictObject({ package: z.string().min(1), version: z.string().min(1) })
})
const pinSchema = z.object({
  name: z.string(), package: z.string(), version: z.string(), sourceCommit: z.string(), source: z.string(),
  sha256: z.string(), archive: z.string(), executable: z.string(), deepLinkScheme: z.string(),
  embeddedSdk: embeddedSdkSchema,
  rejection: rejectionSchema,
  relayHosts: z.array(z.string()).min(1)
})
export type DesktopPin = z.infer<typeof pinSchema>
export const desktopPins: Readonly<Record<DesktopWalletName, DesktopPin>> = {
  maroni: pinSchema.parse(maroniFixture),
  amami: pinSchema.parse(amamiFixture)
}

const identity = z.object({ address: z.string(), publicKey: z.string(), network: z.literal('mainnet') })
const side = z.object({
  status: z.enum(['clean', 'failed', 'degraded']),
  findings: z.array(z.unknown()),
  canceledRequests: z.array(z.unknown())
})

// The verified archive, its package identity and the extracted tree, as scripts/desktop_artifact.py reports them.
function artifactSchema(pin: DesktopPin) {
  return z.strictObject({
    name: z.literal(pin.name),
    version: z.literal(pin.version),
    sourceCommit: z.literal(pin.sourceCommit),
    source: z.literal(pin.source),
    archiveSha256: z.literal(pin.sha256),
    executable: z.literal(pin.executable),
    embeddedSdk: embeddedSdkSchema.refine(sdk => sdk.taquito.version === pin.embeddedSdk.taquito.version &&
      sdk.taquito.commit === pin.embeddedSdk.taquito.commit && sdk.beacon.package === pin.embeddedSdk.beacon.package &&
      sdk.beacon.version === pin.embeddedSdk.beacon.version),
    relayHosts: z.array(z.string()).refine(hosts => hosts.length === pin.relayHosts.length &&
      hosts.every((host, index) => host === pin.relayHosts[index])),
    extractedFileCount: z.number().int().positive(),
    extractedTreeSha256: z.string().regex(/^[a-f0-9]{64}$/),
    extractedFilesMatchArchive: z.literal(true),
    executableSha256: z.string().regex(/^[a-f0-9]{64}$/)
  })
}
export const desktopArtifactSchemas = {
  maroni: artifactSchema(desktopPins.maroni),
  amami: artifactSchema(desktopPins.amami)
} satisfies Record<DesktopWalletName, ReturnType<typeof artifactSchema>>
export const desktopArtifactSchema = z.union([desktopArtifactSchemas.maroni, desktopArtifactSchemas.amami])
export type DesktopArtifact = z.infer<typeof desktopArtifactSchema>

function isRetiredRelay(host: string) {
  return host === 'papers.tech' || host.endsWith('.papers.tech')
}

export function declaredRelayObserved(artifact: Pick<DesktopArtifact, 'relayHosts'>, endpoints: string[]) {
  const hosts = endpoints.flatMap(endpoint => {
    try { return [new URL(endpoint).hostname.toLowerCase()] } catch { return [] }
  })
  return !hosts.some(isRetiredRelay) && hosts.some(host => artifact.relayHosts.includes(host))
}

// The transport an attempt used: the pairing requests the dApp published, decoded by the runner.
export const transportSchema = z.strictObject({
  kind: z.literal(desktopTransport),
  pairings: z.array(z.strictObject({ type: z.string(), version: z.string(), relayServer: z.string() }))
})

// Whether the evidence shows Beacon over a Matrix relay: every pairing is a P2P pairing request that names a
// declared relay, there are as many as the workflow makes, and the wallet itself used a declared relay's Matrix client API.
export function matrixP2pObserved(
  artifact: Pick<DesktopArtifact, 'relayHosts'>, transport: z.infer<typeof transportSchema> | undefined,
  walletEndpoints: string[], expectedPairings: number
) {
  if (!transport || transport.pairings.length !== expectedPairings) return false
  if (!transport.pairings.every(pairing => pairing.type === 'p2p-pairing-request' && artifact.relayHosts.includes(pairing.relayServer))) return false
  return walletEndpoints.some(endpoint => {
    const url = URL.parse(endpoint)
    return !!url && artifact.relayHosts.includes(url.hostname.toLowerCase()) && url.pathname.startsWith('/_matrix/client/')
  })
}

export const desktopMeasurementSchema = z.looseObject({
  attempt: z.number().int().min(0),
  wallet: z.enum(desktopWalletNames),
  picker: z.literal('p2p'),
  transport: transportSchema.optional(),
  workflow: z.enum(['passed', 'failed']),
  stage: z.string(),
  steps: z.array(z.string()).optional(),
  stepResults: z.array(stepResultSchema).optional(),
  artifact: desktopArtifactSchema.optional(),
  walletEndpoints: z.array(z.string()).optional(),
  walletRuntimeVersion: z.string().optional(),
  consumerBrowserVersion: z.string().optional(),
  account: identity.optional(),
  beaconRequests: z.array(z.object({
    operation: z.enum(['permission', 'sign']),
    status: z.enum(['passed', 'rejected']),
    requestId: z.string().min(1),
    responseId: z.string().min(1)
  })).optional(),
  signedRequests: z.array(z.object({
    id: z.string().min(1),
    signature: z.string(),
    requestedPayload: z.string(),
    signingType: z.unknown()
  })),
  signingTypeContract: z.object({ expected: z.literal('micheline'), observed: z.unknown() }).optional(),
  disconnectContract: z.object({ status: z.literal('passed'), accountAfterReload: z.null() }).optional(),
  permissionRejectionContract: z.object({ status: z.literal('passed'), observedAccount: z.null(), code: z.string() }).optional(),
  signingRejectionContract: z.object({ status: z.literal('passed'), observedAccount: z.null(), code: z.string() }).optional(),
  recoveryAfterSigningRejection: z.object({ status: z.literal('passed'), account: identity, secondSignatureVerified: z.literal(true) }).optional(),
  secretScan: z.object({ status: z.enum(['passed', 'failed', 'not-run']) }).optional(),
  health: z.object({
    scope: z.enum(['after-CDP-attachment-including-onboarding', 'wallet-startup-and-post-onboarding']),
    dapp: side,
    wallet: side,
    unattributed: z.array(z.unknown()).optional()
  }).nullable()
})

type DesktopAttempt = z.infer<typeof desktopMeasurementSchema>

const expectedBeaconOrder = [
  'permission:rejected',
  'permission:passed',
  'sign:passed',
  'permission:passed',
  'sign:rejected',
  'permission:passed',
  'sign:passed'
] as const

export function desktopVerdictSpec(wallet: DesktopWalletName): WalletVerdictSpec<DesktopAttempt> {
  return {
    wallet,
    steps: desktopSteps,
    healthScopes: ['after-CDP-attachment-including-onboarding', 'wallet-startup-and-post-onboarding'],
    signatureSource: 'signedRequests',
    requiredSignatures: 2,
    requireDistinctSignatureIds: true,
    attemptSchema: desktopMeasurementSchema,
    artifactDigests: attempts => attempts.map(item => item.artifact?.archiveSha256),
    contractChecks: [michelineSigningTypeCheck<DesktopAttempt>({ signatureSource: 'signedRequests', requireSummary: true })],
    extraChecks(attempt) {
      const reasons: string[] = []
      if (attempt.wallet !== wallet) reasons.push('Evidence names ' + attempt.wallet + ', not ' + wallet)
      const artifact = desktopArtifactSchemas[wallet].safeParse(attempt.artifact).data
      if (!artifact || !attempt.walletRuntimeVersion || !attempt.consumerBrowserVersion || attempt.secretScan?.status !== 'passed') {
        reasons.push('Missing artifact, runtime or health evidence')
      }
      if (artifact && !declaredRelayObserved(artifact, attempt.walletEndpoints ?? [])) {
        reasons.push('Missing declared relay evidence or observed a retired papers.tech wallet relay')
      }
      // One pairing for each permission request: the rejected one and three grants.
      if (artifact && !matrixP2pObserved(artifact, attempt.transport, attempt.walletEndpoints ?? [], 4)) {
        reasons.push('Missing Matrix P2P transport evidence')
      }
      const requests = attempt.beaconRequests ?? []
      if (requests.length !== expectedBeaconOrder.length ||
          new Set(requests.map(request => request.requestId)).size !== requests.length ||
          requests.some((request, index) => request.requestId !== request.responseId ||
            request.operation + ':' + request.status !== expectedBeaconOrder[index]) ||
          requests[2]?.responseId !== attempt.signedRequests[0]?.id ||
          requests[6]?.responseId !== attempt.signedRequests[1]?.id) {
        reasons.push('Missing, mismatched, or stale Beacon request correlation')
      }
      const { rejection } = desktopPins[wallet]
      if (attempt.permissionRejectionContract?.code !== rejection.permission.errorCode ||
          attempt.signingRejectionContract?.code !== rejection.signing.errorCode) {
        reasons.push('Rejection outcome differs from the behaviour declared in the ' + wallet + ' pin')
      }
      if (!attempt.disconnectContract || !attempt.signingRejectionContract ||
          !attempt.recoveryAfterSigningRejection ||
          attempt.recoveryAfterSigningRejection.account.address !== fixture.address ||
          attempt.recoveryAfterSigningRejection.account.publicKey !== fixture.publicKey) {
        reasons.push('Missing rejection or disconnect recovery evidence')
      }
      return reasons
    }
  }
}

export function desktopVerdict(wallet: DesktopWalletName, values: unknown, stats: unknown, expectedAttempts?: number) {
  return evaluateWalletVerdict(desktopVerdictSpec(wallet), values, stats, {
    ...(expectedAttempts !== undefined ? { expectedAttempts } : {})
  })
}
