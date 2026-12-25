import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'
import { desktopPins, desktopVerdict, desktopVerdictSpec } from '../scripts/desktop-verdict.ts'
import type { evaluateWalletVerdict } from '../scripts/verdict-core.ts'
import { completeAttempts, passedStats } from '../tests/desktop-fixture.ts'
import fixture from '../fixtures/account.json' with { type: 'json' }
import baseline from '../fixtures/ambient-baseline.json' with { type: 'json' }

// Complete evidence is clean only for a wallet whose pinned artifact has a reviewed ambient baseline.
// Without one it stops at workflow-passed-without-ambient-baseline and nothing reaches workflow-passed.
const reviewed = (wallet: (typeof desktopWalletNames)[number]) =>
  baseline.some(entry => entry.wallet === wallet && entry.artifactSha256 === desktopPins[wallet].sha256)
let cases = 0
for (const wallet of desktopWalletNames) for (let mask = 0; mask < 256; mask++) {
  const complete = reviewed(wallet) ? 'workflow-passed' : 'workflow-passed-without-ambient-baseline'
  const attempts = completeAttempts(wallet), first = attempts[0]!
  if (mask & 1) first.workflow = 'failed'
  if (mask & 2) first.steps.pop()
  if (mask & 4) first.account.address = 'wrong'
  if (mask & 8) first.signedRequests[0]!.signature = 'invalid'
  if (mask & 16) first.signedRequests[1]!.id = 'first'
  if (mask & 32) first.secretScan.status = 'failed'
  if (mask & 64) first.signedRequests[0]!.requestedPayload += '00'
  if (mask & 128) first.signedRequests[0]!.signingType = 'missing'
  const { status } = desktopVerdict(wallet, attempts, passedStats)
  assert.equal(status === complete, mask === 0, 'counterexample ' + wallet + ' mask ' + mask)
  assert.ok(reviewed(wallet) || status !== 'workflow-passed', 'unreviewed ' + wallet + ' artifact passed at mask ' + mask)
  cases++
}
const coreURL = new URL('../scripts/verdict-core.ts', import.meta.url)
const coreSource = await readFile(coreURL, 'utf8')
const desktopSource = await readFile(new URL('../scripts/desktop-verdict.ts', import.meta.url), 'utf8')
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
for (const wallet of desktopWalletNames) {
  const attempts = completeAttempts(wallet)
  attempts[0]!.signedRequests[0]!.signature = 'invalid'
  assert.equal(mutant.evaluateWalletVerdict(desktopVerdictSpec(wallet), attempts, passedStats).status,
    reviewed(wallet) ? 'workflow-passed' : 'workflow-passed-without-ambient-baseline',
    'mutation control must expose disabled positive signature verification for ' + wallet)
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
console.log(JSON.stringify({
  cases,
  mutationsDetected: 1,
  reviewedArtifacts: desktopWalletNames.filter(reviewed),
  sourceSha256: {
    'scripts/verdict-core.ts': sha(coreSource),
    'scripts/desktop-verdict.ts': sha(desktopSource)
  },
  scope: 'bounded execution of the actual desktop wallet verdict via shared verdict-core, not wallet or network liveness proof'
}))
