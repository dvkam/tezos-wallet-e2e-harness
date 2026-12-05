import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'
import { lifecycleVerdict, lifecycleSteps, templeVerdictSpec } from '../scripts/lifecycle-verdict.ts'
import { validateGraph } from '../scripts/consumer-graph.ts'
import type { evaluateWalletVerdict } from '../scripts/verdict-core.ts'
import baseline from '../baseline.json' with { type: 'json' }
import fixture from '../fixtures/account.json' with { type: 'json' }

const paths = ['scripts/verdict-core.ts', 'scripts/lifecycle-verdict.ts', 'scripts/consumer-graph.ts']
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
assert.equal(lifecycleCounterexamples(lifecycleVerdict), 0)
assert.equal(graphCounterexamples(validateGraph), 0)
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
  { file: 2, before: 'if (expected.resolved && !isRegistryTarballUrl(expected.resolved))', after: 'if (false)', kind: 'graph', name: 'malformed tarball URL accepted' }
] as const
for (const control of controls) {
  const original = before[control.file]
  assert.ok(original && original.includes(control.before), 'Mutation no longer matches current source: ' + control.name)
  const mutated = original.replace(control.before, control.after)
    .replace("from 'zod'", 'from ' + JSON.stringify(pathToFileURL(require.resolve('zod')).href))
    .replace("import fixture from '../fixtures/account.json' with { type: 'json' }", 'const fixture = ' + JSON.stringify(fixture))
    .replace("from '../lib/oracle.ts'", 'from ' + JSON.stringify(new URL('../lib/oracle.ts', import.meta.url).href))
    .replace("from './ambient-findings.ts'", 'from ' + JSON.stringify(new URL('../scripts/ambient-findings.ts', import.meta.url).href))
  const javascript = stripTypeScriptTypes(mutated)
  const changed = await import('data:text/javascript;base64,' + Buffer.from(javascript).toString('base64'))
  let failures: number
  if (control.kind === 'graph') {
    failures = graphCounterexamples(changed.validateGraph)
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
