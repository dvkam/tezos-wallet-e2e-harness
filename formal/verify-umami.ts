import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'
import { umamiVerdict, umamiVerdictSpec } from '../scripts/umami-verdict.ts'
import type { evaluateWalletVerdict } from '../scripts/verdict-core.ts'
import { completeAttempts, passedStats } from '../tests/umami-fixture.ts'
import fixture from '../fixtures/account.json' with { type: 'json' }

let cases = 0
for (let mask = 0; mask < 256; mask++) {
  const attempts = completeAttempts(), first = attempts[0]!
  if (mask & 1) first.workflow = 'failed'
  if (mask & 2) first.steps.pop()
  if (mask & 4) first.account.address = 'wrong'
  if (mask & 8) first.signedRequests[0]!.signature = 'invalid'
  if (mask & 16) first.signedRequests[1]!.id = 'first'
  if (mask & 32) first.secretScan.status = 'failed'
  if (mask & 64) first.signedRequests[0]!.requestedPayload += '00'
  if (mask & 128) first.signedRequests[0]!.signingType = 'missing'
  assert.equal(umamiVerdict(attempts, passedStats).status === 'workflow-passed', mask === 0, 'counterexample mask ' + mask)
  cases++
}
const coreURL = new URL('../scripts/verdict-core.ts', import.meta.url)
const coreSource = await readFile(coreURL, 'utf8')
const umamiSource = await readFile(new URL('../scripts/umami-verdict.ts', import.meta.url), 'utf8')
const mutation = 'if (!verifySignature(expectedPayload, account.publicKey, record.signature))'
assert.ok(coreSource.includes(mutation))
const require = createRequire(import.meta.url)
const mutated = coreSource.replace(mutation, 'if (false)')
  .replace("from 'zod'", 'from ' + JSON.stringify(pathToFileURL(require.resolve('zod')).href))
  .replace("import fixture from '../fixtures/account.json' with { type: 'json' }", 'const fixture = ' + JSON.stringify(fixture))
  .replace("from '../lib/oracle.ts'", 'from ' + JSON.stringify(new URL('../lib/oracle.ts', import.meta.url).href))
  .replace("from './ambient-findings.ts'", 'from ' + JSON.stringify(new URL('../scripts/ambient-findings.ts', import.meta.url).href))
const mutant: { evaluateWalletVerdict: typeof evaluateWalletVerdict } =
  await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(mutated)).toString('base64'))
const attempts = completeAttempts()
attempts[0]!.signedRequests[0]!.signature = 'invalid'
assert.equal(mutant.evaluateWalletVerdict(umamiVerdictSpec, attempts, passedStats).status, 'workflow-passed',
  'mutation control must expose disabled positive signature verification')
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
console.log(JSON.stringify({
  cases,
  mutationsDetected: 1,
  sourceSha256: {
    'scripts/verdict-core.ts': sha(coreSource),
    'scripts/umami-verdict.ts': sha(umamiSource)
  },
  scope: 'bounded execution of actual Umami verdict via shared verdict-core, not wallet or network liveness proof'
}))
