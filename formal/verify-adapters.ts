import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { publishAdapterResult } from '../scripts/adapter-publication.ts'
import { createHash } from 'node:crypto'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { kukaiVerdict, kukaiVerdictSpec } from '../scripts/kukai-verdict.ts'
import type { evaluateWalletVerdict } from '../scripts/verdict-core.ts'
import { cleanKukaiAttempts, completeStats } from './kukai-fixture.ts'
import fixture from '../fixtures/account.json' with { type: 'json' }

const files = [
  'scripts/verdict-core.ts',
  'scripts/kukai-verdict.ts',
  'scripts/run-wallet.ts',
  'scripts/run-adapter.ts',
  'e2e/kukai.spec.ts',
  'formal/AdapterPublication.tla',
  'scripts/adapter-publication.ts',
  'scripts/adapter-cleanup.ts'
]
const before = await Promise.all(files.map(file => readFile(file, 'utf8')))
const [verdictCore, , runner, , , , publisher] = before
assert.ok(verdictCore && runner && publisher, 'Missing adapter verification sources')
let cases = 0
// Exhaust every subset of these seven independent evidence failures against the real validator.
for (let mask = 0; mask < 128; mask++) {
  const attempts = cleanKukaiAttempts()
  if (mask & 1) attempts[1].attempt = 0
  if (mask & 2) attempts[0].signed.response.signature = 'invalid'
  if (mask & 4) attempts[0].steps.pop()
  if (mask & 8) attempts[0].signed.response.signingType = 'raw'
  if (mask & 16) {
    attempts[0].health.wallet.status = 'degraded'
    attempts[0].health.wallet.findings.push({ kind: 'console-error', detail: 'control' })
  }
  if (mask & 64) attempts[2].health.unattributed.push({ kind: 'console-error', detail: 'third origin' })
  const stats = mask & 32 ? { ...completeStats, skipped: 1 } : completeStats
  assert.equal(kukaiVerdict(attempts, stats).status === 'workflow-passed', mask === 0)
  cases++
}
const controls = [
  ['const unattributedErrors = attempts.some(item => (item.health?.unattributed?.length ?? 0) > 0)', 'const unattributedErrors = false', 'unattributed health',
    () => { const v = cleanKukaiAttempts(); v[2].health.unattributed.push({ kind: 'console-error', detail: 'control' }); return [v, completeStats] }],
  ['if (!statisticsSchema.safeParse(stats).success)', 'if (false)', 'statistics',
    () => [cleanKukaiAttempts(), { ...completeStats, skipped: 1 }]],
  ['if (attemptIds.size !== expectedAttempts || attempts.some(item => item.attempt < 0 || item.attempt >= expectedAttempts))', 'if (false)', 'duplicate attempt',
    () => { const v = cleanKukaiAttempts(); v[1].attempt = 0; return [v, completeStats] }],
  ['if (!verifySignature(expectedPayload, account.publicKey, record.signature))', 'if (false)', 'signature',
    () => { const v = cleanKukaiAttempts(); v[0].signed.response.signature = 'invalid'; return [v, completeStats] }],
  ['const walletErrors = hasBlockingWalletFindings(findings)', 'const walletErrors = false', 'wallet health',
    () => { const v = cleanKukaiAttempts(); v[0].health.wallet.status = 'degraded'; v[0].health.wallet.findings.push({ kind: 'console-error', detail: 'control' }); return [v, completeStats] }]
] as const
const require = createRequire(import.meta.url)
for (const [needle, replacement, name, data] of controls) {
  assert.ok(verdictCore.includes(needle), 'Mutation source drift: ' + name)
  const source: string = verdictCore.replace(needle, replacement)
    .replace("from 'zod'", 'from ' + JSON.stringify(pathToFileURL(require.resolve('zod')).href))
    .replace("import fixture from '../fixtures/account.json' with { type: 'json' }", 'const fixture = ' + JSON.stringify(fixture))
    .replace("from '../lib/oracle.ts'", 'from ' + JSON.stringify(new URL('../lib/oracle.ts', import.meta.url).href))
    .replace("from './ambient-findings.ts'", 'from ' + JSON.stringify(new URL('../scripts/ambient-findings.ts', import.meta.url).href))
  const module: { evaluateWalletVerdict: typeof evaluateWalletVerdict } =
    await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'))
  const [values, stats] = data()
  assert.equal(module.evaluateWalletVerdict(kukaiVerdictSpec, values, stats).status, 'workflow-passed', 'Mutation did not produce false acceptance: ' + name)
}
const directory = await mkdtemp(path.join(tmpdir(), 'adapter-publication-control-'))
try {
  const destination = path.join(directory, 'result.json')
  for (const interrupted of [false, true])
  for (const status of ['workflow-passed', 'failed', 'workflow-passed-with-wallet-findings'] as const) {
    const report = { status }
    assert.equal(publishAdapterResult(report, interrupted, destination),
      !interrupted && status === 'workflow-passed' ? 0 : 1)
    assert.equal(JSON.parse(await readFile(destination, 'utf8')).status, interrupted ? 'interrupted' : status)
    cases++
  }
  const source = publisher.replace("if (interrupted) report.status = 'interrupted'", 'if (false) report.status = "interrupted"')
  assert.notEqual(source, publisher, 'Publication mutation source drift')
  const module = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'))
  assert.equal(module.publishAdapterResult({ status: 'workflow-passed' }, true, destination), 0,
    'Removed guard must reproduce a false clean publication')
  assert.equal(JSON.parse(await readFile(destination, 'utf8')).status, 'workflow-passed')
} finally { await rm(directory, { recursive: true, force: true }) }
assert.ok(runner.includes("process.exitCode = publishAdapterResult(report, interrupted, path.join(directory, 'result.json'))"),
  'Runner must call the verified synchronous publisher')
assert.deepEqual(await Promise.all(files.map(file => readFile(file, 'utf8'))), before, 'Source changed during verification')
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
console.log(JSON.stringify({ cases, killedMutants: controls.length + 1,
  sourceSha256: Object.fromEntries(before.map((source, i) => [files[i], hash(source)])) }, null, 2))
