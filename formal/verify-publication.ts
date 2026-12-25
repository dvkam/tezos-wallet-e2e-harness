import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'
import { lifecycleVerdict, lifecycleSteps, templeVerdictSpec } from '../scripts/lifecycle-verdict.ts'
import { validateGraph } from '../scripts/consumer-graph.ts'
import { beaconTarballName, loadRemoteSdkConfig, taquitoTarballName, validateRemoteGraph } from '../scripts/remote-sdk.ts'
import type { evaluateWalletVerdict } from '../scripts/verdict-core.ts'
import baseline from '../baseline.json' with { type: 'json' }
import fixture from '../fixtures/account.json' with { type: 'json' }

const paths = ['scripts/verdict-core.ts', 'scripts/lifecycle-verdict.ts', 'scripts/consumer-graph.ts', 'scripts/remote-sdk.ts']
const before = await Promise.all(paths.map(name => readFile(name, 'utf8')))
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const require = createRequire(import.meta.url)
const stats = { expected: 3, unexpected: 0, skipped: 0, flaky: 0 }
const clean = { status: 'clean', findings: [], canceledRequests: [] }
const validSignature = 'edsigu4QgRjMBRfXuoMVfXDpM8uoQcBaNnjRzeAwpbNCAsKjBKkMrFu6WLud8dATuCmffABZJdT8VvnNbUFWtR2bVuty9mSPN7k'
let checked = 0

// Exhaust the declared finite domain against the real production validator.
function buildAttempts(opts: {
  count: number
  duplicate: boolean
  dappHealthy: boolean
  healthy: boolean
  attributed: boolean
  contract: boolean
  complete: boolean
  signatureValid: boolean
}) {
  return Array.from({ length: opts.count }, (_, index) => ({
    attempt: opts.duplicate ? 0 : index, workflow: 'passed',
    steps: opts.complete ? [...lifecycleSteps] : [],
    account: { address: fixture.address, publicKey: fixture.publicKey, network: 'mainnet' },
    signed: {
      requestedPayload: fixture.payload,
      response: { signature: opts.signatureValid ? validSignature : 'invalid', signingType: opts.contract ? 'micheline' : null }
    },
    signingTypeContract: { expected: 'micheline', observed: opts.contract ? 'micheline' : null },
    health: {
      scope: 'post-onboarding',
      unattributed: opts.attributed || index !== opts.count - 1 ? [] : [{ kind: 'console-error', detail: 'third origin' }],
      dapp: opts.dappHealthy ? clean : { ...clean, status: 'failed', findings: ['pageerror'] },
      wallet: opts.healthy ? clean : { ...clean, status: 'degraded', findings: ['HTTP error'] }
    }
  }))
}

function lifecycleCounterexamples(check: typeof lifecycleVerdict, full = true) {
  let counterexamples = 0
  const counts = full ? [0, 1, 2, 3, 4] : [2, 3]
  for (const count of counts)
  for (const duplicate of [false, true])
  for (const dappHealthy of [true, false])
  for (const healthy of [true, false])
  for (const attributed of [true, false])
  for (const contract of [true, false])
  for (const statistics of [true, false])
  for (const complete of [true, false]) {
    const sigValues = (count === 3 && !duplicate && dappHealthy && healthy && attributed && contract && statistics && complete)
      ? [true, false]
      : [true]
    for (const signatureValid of sigValues) {
      const values = buildAttempts({ count, duplicate, dappHealthy, healthy, attributed, contract, complete, signatureValid })
      for (const artifact of [baseline.wallet.sha256, 'a'.repeat(64)]) {
        const expected = count === 3 && !duplicate && dappHealthy && healthy && attributed && contract &&
          statistics && complete && signatureValid && artifact === baseline.wallet.sha256
        let passed = false
        try { passed = check(values, statistics ? stats : { ...stats, skipped: 1 }, artifact).status === 'workflow-passed' } catch {}
        if (passed !== expected) counterexamples++
        checked++
      }
    }
  }
  return counterexamples
}
function graphCounterexamples(check: typeof validateGraph) {
  let counterexamples = 0
  const provenanceCases = [
    { valid: true, fields: { resolved: 'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz', integrity: 'sha512-control' } },
    { valid: false, fields: {} },
    { valid: false, fields: { resolved: 'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz', integrity: 'sha1-weak' } },
    { valid: false, fields: { resolved: 'https://registry.npmjs.org/sdk.tgz?x=1', integrity: 'sha512-control' } },
    { valid: false, fields: { resolved: 'https://registry.npmjs.org/sdk.zip', integrity: 'sha512-control' } },
    { valid: false, fields: { resolved: 'https://user@registry.npmjs.org/sdk.tgz', integrity: 'sha512-control' } }
  ]
  for (const version of ['4.8.5-ecad', '4.8.4-ecad'])
  for (const provenance of provenanceCases)
  for (const extra of [true, false])
  for (const missing of [true, false]) {
    const location = 'node_modules/@ecadlabs/beacon-dapp'
    const lock = { packages: { '': {}, [location]: {
      version: '4.8.5-ecad',
      ...provenance.fields
    } } }
    const inventory = missing ? [] : [{ path: location, name: '@ecadlabs/beacon-dapp', version }]
    if (extra) inventory.push({ path: 'node_modules/extra', name: 'extra', version: '1.0.0' })
    const expected = version === '4.8.5-ecad' && provenance.valid && !extra && !missing
    // With no package present, version and provenance don't alter the missing-package rejection.
    let accepted = false
    try { check(lock, inventory); accepted = true } catch {}
    if (accepted !== expected) counterexamples++
    checked++
  }
  return counterexamples
}
const remoteConfig = loadRemoteSdkConfig()
function remoteGraphCounterexamples(check: typeof validateRemoteGraph) {
  let counterexamples = 0
  const taquitoFile = taquitoTarballName('taquito', remoteConfig.taquito.version)
  const taquitoIntegrity = remoteConfig.taquito.tarballs[taquitoFile]!
  const beaconFile = beaconTarballName('beacon-dapp', remoteConfig.beacon.version)
  const beaconIntegrity = remoteConfig.beacon.tarballs[beaconFile]!

  const taquitoCases: { valid: boolean; name: string; location?: string; version?: string; resolved: string; integrity: string }[] = [
    { valid: true, name: '@taquito/taquito', resolved: `file:.remote-sdk/${taquitoFile}`, integrity: taquitoIntegrity },
    { valid: false, name: '@taquito/taquito', resolved: 'https://registry.npmjs.org/@taquito/taquito/-/taquito-25.2.0.tgz', integrity: taquitoIntegrity },
    { valid: false, name: '@taquito/taquito', resolved: `https://pkg.pr.new/ecadlabs/taquito/@taquito/taquito@${remoteConfig.taquito.commit}`, integrity: taquitoIntegrity },
    { valid: false, name: '@taquito/taquito', resolved: `file:.remote-sdk/${taquitoFile}`, integrity: 'sha512-tampered==' },
    { valid: false, name: '@taquito/unpinned', resolved: 'file:.remote-sdk/taquito-unpinned-25.2.0.tgz', integrity: taquitoIntegrity },
    // Published packages in the scope that the monorepo does not build come from npm, and only from npm.
    { valid: true, name: '@taquito/sapling-wasm', version: '0.3.0', resolved: 'https://registry.npmjs.org/@taquito/sapling-wasm/-/sapling-wasm-0.3.0.tgz', integrity: 'sha512-wasm==' },
    { valid: false, name: '@taquito/sapling-wasm', version: '0.3.0', resolved: 'file:.remote-sdk/taquito-sapling-wasm-0.3.0.tgz', integrity: 'sha512-wasm==' },
    { valid: false, name: '@taquito/sapling-wasm', version: '0.3.0', resolved: 'https://registry.npmjs.org/buffer/-/buffer-6.0.3.tgz', integrity: 'sha512-wasm==' },
    { valid: false, name: '@taquito/sapling-wasm', version: '0.3.0', resolved: 'https://registry.npmjs.org/@taquito/sapling-wasm/-/../../../buffer/-/buffer-6.0.3.tgz', integrity: 'sha512-wasm==' },
    // Another package installed where the SDK is imported from.
    { valid: false, name: 'aliased', location: '@taquito/rpc', version: '6.0.3', resolved: 'https://registry.npmjs.org/aliased/-/aliased-6.0.3.tgz', integrity: 'sha512-aliased==' }
  ]
  const beaconCases = [
    { valid: true, name: '@ecadlabs/beacon-dapp', resolved: `file:.remote-sdk/${beaconFile}`, integrity: beaconIntegrity },
    { valid: false, name: '@ecadlabs/beacon-dapp', resolved: `file:.remote-sdk/${beaconFile}`, integrity: 'sha512-tampered==' },
    { valid: false, name: '@ecadlabs/beacon-dapp', resolved: 'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.9.0-ecad.tgz', integrity: beaconIntegrity },
    { valid: false, name: '@ecadlabs/beacon-unpinned', resolved: `file:.remote-sdk/${beaconTarballName('beacon-unpinned', remoteConfig.beacon.version)}`, integrity: beaconIntegrity }
  ]
  const transitiveCases = [
    { valid: true, resolved: 'https://registry.npmjs.org/buffer/-/buffer-6.0.3.tgz', integrity: 'sha512-buffer==' },
    { valid: false, resolved: 'https://evil.example/buffer-6.0.3.tgz', integrity: 'sha512-buffer==' },
    { valid: false, resolved: 'https://registry.npmjs.org/buffer/-/buffer-6.0.3.tgz', integrity: 'sha1-weak==' },
    { valid: false, resolved: 'https://registry.npmjs.org/buffer/-/buffer-6.0.3.tgz', integrity: undefined }
  ]
  for (const taquito of taquitoCases)
  for (const beacon of beaconCases)
  for (const transitive of transitiveCases)
  for (const duplicate of [false, true])
  for (const missing of [false, true]) {
    const taquitoPath = 'node_modules/' + (taquito.location ?? taquito.name)
    const taquitoVersion = taquito.version ?? remoteConfig.taquito.version
    const beaconPath = 'node_modules/' + beacon.name
    const lock = {
      packages: {
        '': {},
        [taquitoPath]: { ...(taquito.location ? { name: taquito.name } : {}), version: taquitoVersion, resolved: taquito.resolved, integrity: taquito.integrity },
        [beaconPath]: { version: remoteConfig.beacon.version, resolved: beacon.resolved, integrity: beacon.integrity },
        'node_modules/buffer': {
          version: '6.0.3',
          resolved: transitive.resolved,
          ...(transitive.integrity ? { integrity: transitive.integrity } : {})
        }
      }
    }
    const inventory = [
      { path: taquitoPath, name: taquito.name, version: taquitoVersion },
      { path: beaconPath, name: beacon.name, version: remoteConfig.beacon.version },
      ...(missing ? [] : [{ path: 'node_modules/buffer', name: 'buffer', version: '6.0.3' }])
    ]
    if (duplicate) inventory.push(inventory[0]!)
    const expected = taquito.valid && beacon.valid && transitive.valid && !duplicate && !missing
    let accepted = false
    try { check(lock, inventory, remoteConfig); accepted = true } catch {}
    if (accepted !== expected) counterexamples++
    checked++
  }
  return counterexamples
}
assert.equal(lifecycleCounterexamples(lifecycleVerdict), 0)
assert.equal(graphCounterexamples(validateGraph), 0)
assert.equal(remoteGraphCounterexamples(validateRemoteGraph), 0)
const controls = [
  { file: 0, before: 'const unattributedErrors = attempts.some(item => (item.health?.unattributed?.length ?? 0) > 0)', after: 'const unattributedErrors = false', kind: 'core', name: 'ignored unattributed health' },
  { file: 0, before: 'const dappErrors = findings.dapp.length > 0', after: 'const dappErrors = false', kind: 'core', name: 'ignored dapp health' },
  { file: 0, before: 'const contractErrors = contractFindings.length > 0', after: 'const contractErrors = false', kind: 'core', name: 'ignored signing contract' },
  { file: 0, before: 'const walletErrors = hasBlockingWalletFindings(findings)', after: 'const walletErrors = false', kind: 'core', name: 'ignored wallet health' },
  { file: 0, before: ': !findings.baselineMatched ?', after: ': false ?', kind: 'core', name: 'ignored wallet artifact baseline' },
  { file: 0, before: 'if (!statisticsSchema.safeParse(stats).success)', after: 'if (false)', kind: 'core', name: 'ignored test statistics' },
  { file: 0, before: 'if (attemptIds.size !== expectedAttempts || attempts.some(item => item.attempt < 0 || item.attempt >= expectedAttempts))', after: 'if (false)', kind: 'core', name: 'duplicate attempts accepted' },
  { file: 0, before: 'if (!verifySignature(expectedPayload, account.publicKey, record.signature))', after: 'if (false)', kind: 'core', name: 'invalid signature accepted' },
  { file: 2, before: 'if (pkg.version !== expected.version)', after: 'if (false)', kind: 'graph', name: 'installed version mismatch accepted' },
  { file: 2, before: "if (!expected.integrity || !expected.resolved?.startsWith('https://registry.npmjs.org/'))", after: 'if (false)', kind: 'graph', name: 'missing registry provenance accepted' },
  { file: 2, before: "if (expected.integrity && !expected.integrity.startsWith('sha512-'))", after: 'if (false)', kind: 'graph', name: 'weak integrity accepted' },
  { file: 2, before: 'if (expected.resolved && !isRegistryTarballUrl(expected.resolved))', after: 'if (false)', kind: 'graph', name: 'malformed tarball URL accepted' },
  { file: 3, before: 'if (expected.resolved !== expectedResolved || expected.integrity !== expectedIntegrity) {\n        throw new Error(`Unexpected remote Taquito provenance or integrity at ${pkg.path}`)', after: 'if (false) {\n        throw new Error(`Unexpected remote Taquito provenance or integrity at ${pkg.path}`)', kind: 'remote-graph', name: 'remote Taquito provenance or integrity mismatch accepted' },
  { file: 3, before: 'if (expected.resolved !== expectedResolved || expected.integrity !== expectedIntegrity) {\n        throw new Error(`Unexpected remote Beacon provenance or integrity at ${pkg.path}`)', after: 'if (false) {\n        throw new Error(`Unexpected remote Beacon provenance or integrity at ${pkg.path}`)', kind: 'remote-graph', name: 'remote Beacon provenance or integrity mismatch accepted' },
  { file: 3, before: 'if (expected.resolved !== expectedResolved || expected.integrity !== expectedIntegrity) {\n        throw new Error(`Unexpected remote Taquito provenance', after: 'if (expected.integrity !== expectedIntegrity) {\n        throw new Error(`Unexpected remote Taquito provenance', kind: 'remote-graph', name: 'remote Taquito source ignored' },
  { file: 3, before: 'if (expected.resolved !== expectedResolved || expected.integrity !== expectedIntegrity) {\n        throw new Error(`Unexpected remote Beacon provenance', after: 'if (expected.integrity !== expectedIntegrity) {\n        throw new Error(`Unexpected remote Beacon provenance', kind: 'remote-graph', name: 'remote Beacon source ignored' },
  { file: 3, before: 'expected.resolved !== `https://registry.npmjs.org/${pkg.name}/-/${pkg.name.slice(\'@taquito/\'.length)}-${pkg.version}.tgz`', after: 'false', kind: 'remote-graph', name: 'remote registry exemption accepts another package' },
  { file: 3, before: 'expected.resolved !== `https://registry.npmjs.org/${pkg.name}/-/${pkg.name.slice(\'@taquito/\'.length)}-${pkg.version}.tgz`', after: '!expected.resolved.startsWith(`https://registry.npmjs.org/${pkg.name}/-/`)', kind: 'remote-graph', name: 'remote registry exemption accepts a path outside the package' },
  { file: 3, before: 'if (/^@(?:taquito\\/|ecadlabs\\/beacon-)/.test(importName) && pkg.name !== importName)', after: 'if (false)', kind: 'remote-graph', name: 'remote package installed under an SDK name accepted' },
  { file: 3, before: "!config.taquito.registryPackages.includes(pkg.name.slice('@taquito/'.length))", after: 'false', kind: 'remote-graph', name: 'remote registry exemption applied to every Taquito package' },
  { file: 3, before: 'else if (!isRegistryTarballUrl(expected.resolved))', after: 'else if (false)', kind: 'remote-graph', name: 'remote non-registry transitive accepted' },
  { file: 3, before: "if (!expected.integrity || !expected.integrity.startsWith('sha512-'))", after: 'if (false)', kind: 'remote-graph', name: 'remote weak or missing integrity accepted' },
  { file: 3, before: 'if (paths.has(pkg.path)) throw new Error(\'Duplicate installed path: \' + pkg.path)', after: 'if (false) throw new Error(\'Duplicate installed path: \' + pkg.path)', kind: 'remote-graph', name: 'remote duplicate installed path accepted' },
  { file: 3, before: "if (location && !paths.has(location) && !pkg.optional) throw new Error('Missing required installed package: ' + location)", after: "if (false) throw new Error('Missing required installed package: ' + location)", kind: 'remote-graph', name: 'remote missing required package accepted' }
] as const
for (const control of controls) {
  const original = before[control.file]
  assert.ok(original && original.includes(control.before), 'Mutation no longer matches current source: ' + control.name)
  const mutated = original.replace(control.before, control.after)
    .replace("const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))", 'const root = ' + JSON.stringify(process.cwd()))
    .replace("if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))", 'if (false)')
    .replace("from 'zod'", 'from ' + JSON.stringify(pathToFileURL(require.resolve('zod')).href))
    .replace("import fixture from '../fixtures/account.json' with { type: 'json' }", 'const fixture = ' + JSON.stringify(fixture))
    .replace("from '../lib/oracle.ts'", 'from ' + JSON.stringify(new URL('../lib/oracle.ts', import.meta.url).href))
    .replace("from './ambient-findings.ts'", 'from ' + JSON.stringify(new URL('../scripts/ambient-findings.ts', import.meta.url).href))
  const javascript = stripTypeScriptTypes(mutated)
  const changed = await import('data:text/javascript;base64,' + Buffer.from(javascript).toString('base64'))
  let failures: number
  if (control.kind === 'graph') {
    failures = graphCounterexamples(changed.validateGraph)
  } else if (control.kind === 'remote-graph') {
    failures = remoteGraphCounterexamples(changed.validateRemoteGraph)
  } else {
    const mutatedEvaluate: typeof evaluateWalletVerdict = changed.evaluateWalletVerdict
    const mutatedLifecycle: typeof lifecycleVerdict = (values, runStats, artifactSha256, expectedAttempts) => {
      const result = mutatedEvaluate(templeVerdictSpec, values, runStats, {
        artifactSha256,
        ...(expectedAttempts !== undefined ? { expectedAttempts } : {})
      })
      if (result.status === 'diagnostic-failed') throw new Error(result.reasons.join('; '))
      return result
    }
    failures = lifecycleCounterexamples(mutatedLifecycle, false)
  }
  assert.ok(failures > 0, 'Verification missed broken variant: ' + control.name)
  console.log(control.name + ': detected ' + failures + ' counterexamples')
}
const after = await Promise.all(paths.map(name => readFile(name, 'utf8')))
assert.deepEqual(after.map(hash), before.map(hash), 'Covered source changed during verification')
console.log('Bounded production-validator verification passed. Cases including mutations: ' + checked)
console.log(JSON.stringify(Object.fromEntries(paths.map((name, index) => [name, hash(before[index] ?? '')])), null, 2))
