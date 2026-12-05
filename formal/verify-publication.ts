import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { lifecycleVerdict, lifecycleSteps } from '../scripts/lifecycle-verdict.ts'
import { validateGraph } from '../scripts/consumer-graph.ts'
import baseline from '../baseline.json' with { type: 'json' }

const paths = ['scripts/lifecycle-verdict.ts', 'scripts/consumer-graph.ts']
const before = await Promise.all(paths.map(name => readFile(name, 'utf8')))
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const stats = { expected: 3, unexpected: 0, skipped: 0, flaky: 0 }
const clean = { status: 'clean', findings: [], canceledRequests: [] }
let checked = 0

// Exhaust the declared finite domain against the real production validator.
function lifecycleCounterexamples(check: typeof lifecycleVerdict) {
  let counterexamples = 0
  for (const count of [0, 1, 2, 3, 4])
  for (const duplicate of [false, true])
  for (const dappHealthy of [true, false])
  for (const healthy of [true, false])
  for (const attributed of [true, false])
  for (const contract of [true, false])
  for (const statistics of [true, false])
  for (const complete of [true, false]) {
    const values = Array.from({ length: count }, (_, index) => ({
      attempt: duplicate ? 0 : index, workflow: 'passed',
      steps: complete ? [...lifecycleSteps] : [],
      signingTypeContract: { expected: 'micheline', observed: contract ? 'micheline' : null },
      health: {
        scope: 'post-onboarding',
        unattributed: attributed || index !== count - 1 ? [] : [{ kind: 'console-error', detail: 'third origin' }],
        dapp: dappHealthy ? clean : { ...clean, status: 'failed', findings: ['pageerror'] },
        wallet: healthy ? clean : { ...clean, status: 'degraded', findings: ['HTTP error'] }
      }
    }))
    for (const artifact of [baseline.wallet.sha256, 'a'.repeat(64)]) {
      const expected = count === 3 && !duplicate && dappHealthy && healthy && attributed && contract &&
        statistics && complete && artifact === baseline.wallet.sha256
      let passed = false
      try { passed = check(values, statistics ? stats : { ...stats, skipped: 1 }, artifact).status === 'workflow-passed' } catch {}
      if (passed !== expected) counterexamples++
      checked++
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
  { file: 0, before: 'const unattributedErrors = attempts.some(value => value.health.unattributed.length > 0)', after: 'const unattributedErrors = false', kind: 'lifecycle', name: 'ignored unattributed health' },
  { file: 0, before: 'const dappErrors = findings.dapp.length > 0', after: 'const dappErrors = false', kind: 'lifecycle', name: 'ignored dapp health' },
  { file: 0, before: 'const contractErrors = contractFindings.length > 0', after: 'const contractErrors = false', kind: 'lifecycle', name: 'ignored signing contract' },
  { file: 0, before: 'const walletErrors = hasBlockingWalletFindings(findings)', after: 'const walletErrors = false', kind: 'lifecycle', name: 'ignored wallet health' },
  { file: 0, before: ': !findings.baselineMatched ?', after: ': false ?', kind: 'lifecycle', name: 'ignored wallet artifact baseline' },
  { file: 0, before: 'if (!statistics.safeParse(stats).success)', after: 'if (false)', kind: 'lifecycle', name: 'ignored test statistics' },
  { file: 0, before: 'if (new Set(attempts.map(value => value.attempt)).size !== 3)', after: 'if (false)', kind: 'lifecycle', name: 'duplicate attempts accepted' },
  { file: 1, before: 'if (pkg.version !== expected.version)', after: 'if (false)', kind: 'graph', name: 'installed version mismatch accepted' },
  { file: 1, before: "if (!expected.integrity || !expected.resolved?.startsWith('https://registry.npmjs.org/'))", after: 'if (false)', kind: 'graph', name: 'missing registry provenance accepted' },
  { file: 1, before: "if (expected.integrity && !expected.integrity.startsWith('sha512-'))", after: 'if (false)', kind: 'graph', name: 'weak integrity accepted' },
  { file: 1, before: 'if (expected.resolved && !isRegistryTarballUrl(expected.resolved))', after: 'if (false)', kind: 'graph', name: 'malformed tarball URL accepted' }
]
for (const control of controls) {
  const original = before[control.file]
  assert.ok(original && original.includes(control.before), 'Mutation no longer matches current source: ' + control.name)
  const javascript = stripTypeScriptTypes(original.replace(control.before, control.after)
    .replace("'zod'", JSON.stringify(import.meta.resolve('zod')))
    .replace("'./ambient-findings.ts'", JSON.stringify(new URL('../scripts/ambient-findings.ts', import.meta.url).href)))
  const changed = await import('data:text/javascript;base64,' + Buffer.from(javascript).toString('base64'))
  const failures = control.kind === 'graph' ? graphCounterexamples(changed.validateGraph) : lifecycleCounterexamples(changed.lifecycleVerdict)
  assert.ok(failures > 0, 'Verification missed broken variant: ' + control.name)
  console.log(control.name + ': detected ' + failures + ' counterexamples')
}
const after = await Promise.all(paths.map(name => readFile(name, 'utf8')))
assert.deepEqual(after.map(hash), before.map(hash), 'Covered source changed during verification')
console.log('Bounded production-validator verification passed. Cases including mutations: ' + checked)
console.log(JSON.stringify(Object.fromEntries(paths.map((name, index) => [name, hash(before[index] ?? '')])), null, 2))
