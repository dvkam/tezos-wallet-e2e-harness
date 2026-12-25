import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describeSummary, fingerprint, normalizeError, summarizeAttempts, summarizeReport } from '../scripts/failure-summary.ts'

const ansi = (text: string) => '\u001b[2m' + text + '\u001b[22m'
// The error Playwright records when the stable lane never completes its disconnect.
const disconnectError = (sequence: number) => 'Error: ' + ansi('expect(') + '\u001b[31mreceived\u001b[39m' + ansi(').') + 'toEqual' + ansi('(') +
  '\u001b[32mexpected\u001b[39m' + ansi(') // deep equality') + '\n\n\u001b[32m- Expected  - 1\u001b[39m\n\u001b[31m+ Received  + 1\u001b[39m\n\n' +
  ansi('  Object {') + '\n' + ansi('    "operation": "disconnect",') + '\n' + ansi('    "sequence": ' + sequence + ',') + '\n' +
  '\u001b[32m-   "status": "passed",\u001b[39m\n\u001b[31m+   "status": "pending",\u001b[39m\n' + ansi('  }') +
  '\n\nCall Log:\n- Timeout 30000ms exceeded while waiting on the predicate'
const popupError = 'Error: locator.click: Target page, context or browser has been closed\nCall log:\n' +
  "\u001b[2m  - waiting for getByTestId('ConfirmPage/SignAction/RejectButton')\u001b[22m\n"
const steps = ['onboard', 'sign', 'reject signing', 'disconnect']
const passed = (count: number, ms = 1000) => steps.slice(0, count).map((step, index) =>
  ({ step, status: 'passed', startedAt: '2026-12-25T08:00:0' + index + '.000Z', durationMs: ms + index }))
const attempt = (index: number, results: unknown[], workflow = 'passed') => ({ attempt: index, workflow, stepResults: results })
const failedAt = (index: number, count: number, error: string, durationMs: number) => attempt(index, [
  ...passed(count), { step: steps[count], status: 'failed', error, startedAt: '2026-12-25T08:01:00.000Z', durationMs }
], 'failed')
const noFindings = { protocol: [], dapp: [], walletRequestHandling: [], ambientService: [] }

test('an error normalizes to the same text across attempts, colours, numbers and identifiers', () => {
  const first = normalizeError(disconnectError(6))
  assert.deepEqual(first, {
    head: 'Error: expect(received).toEqual(expected) // deep equality',
    detail: ['- "status": "passed",', '+ "status": "pending",']
  })
  assert.deepEqual(normalizeError(disconnectError(1)), first)
  assert.deepEqual(normalizeError(popupError), { head: 'Error: locator.click: Target page, context or browser has been closed',
    detail: ["Locator: getByTestId('ConfirmPage/SignAction/RejectButton')"] })
  // The onboarding poll that timed out in report temple-lifecycle-K5Sh0I.
  assert.deepEqual(normalizeError('Error: ' + ansi('expect(') + 'received' + ansi(').') + 'toBe' + ansi('(') + 'expected' + ansi(') // Object.is equality') +
    '\n\nExpected: \u001b[32mtrue\u001b[39m\nReceived: \u001b[31mfalse\u001b[39m\n\nCall Log:\n- Timeout 5000ms exceeded while waiting on the predicate'),
    { head: 'Error: expect(received).toBe(expected) // Object.is equality', detail: ['Expected: true', 'Received: false'] })
  assert.equal(normalizeError('TimeoutError: page.waitForFunction: Timeout 20000ms exceeded.').head,
    'TimeoutError: page.waitForFunction: Timeout <n>ms exceeded.')
  assert.equal(normalizeError('Error: request 4eb1ed62-f796-be0b-8ac1-3a3ddc00142d to chrome-extension://hokgonglenoomhbplkjfolbonkamdacp/confirm.html failed for tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL').head,
    'Error: request <uuid> to chrome-extension://<extension>/confirm.html failed for <address>')
})

test('an HTTP status keeps two failures apart, other numbers do not', () => {
  const id = (text: string) => normalizeError(text).head
  assert.notEqual(id('Error: Request failed with status 400'), id('Error: Request failed with status 500'))
  assert.notEqual(id('Error: HTTP 404 after 12 ms'), id('Error: HTTP 503 after 12 ms'))
  assert.equal(id('Error: HTTP 404 after 12 ms'), id('Error: HTTP 404 after 340 ms'))
  assert.equal(id('Error: status 12 of 30'), id('Error: status 9 of 31'))
})

test('attempts that fail the same way share one fingerprint and group by first failing step', () => {
  const attempts = [
    failedAt(0, 3, disconnectError(6), 29_174), failedAt(1, 3, disconnectError(6), 29_418),
    failedAt(2, 2, popupError, 812), attempt(3, passed(4)), failedAt(4, 3, disconnectError(6), 29_617)
  ]
  const summary = summarizeAttempts('temple', attempts, noFindings)
  assert.deepEqual(summary.attempts, { total: 5, passed: 1, failed: 4 })
  assert.deepEqual(summary.failures, [
    {
      fingerprint: fingerprint(['failure', 'temple', 'disconnect', 'Error: expect(received).toEqual(expected) // deep equality', '- "status": "passed",', '+ "status": "pending",']),
      step: 'disconnect', error: 'Error: expect(received).toEqual(expected) // deep equality',
      detail: ['- "status": "passed",', '+ "status": "pending",'], count: 3, attempts: [0, 1, 4]
    },
    {
      fingerprint: fingerprint(['failure', 'temple', 'reject signing', 'Error: locator.click: Target page, context or browser has been closed', "Locator: getByTestId('ConfirmPage/SignAction/RejectButton')"]),
      step: 'reject signing', error: 'Error: locator.click: Target page, context or browser has been closed',
      detail: ["Locator: getByTestId('ConfirmPage/SignAction/RejectButton')"], count: 1, attempts: [2]
    }
  ])
  assert.match(summary.failures[0]!.fingerprint, /^fp1-[0-9a-f]{16}$/)
  assert.notEqual(summary.failures[0]!.fingerprint, summary.failures[1]!.fingerprint)
  // The same failure in another run, order and wallet timing changed, keeps its fingerprint.
  const again = summarizeAttempts('temple', [failedAt(7, 3, disconnectError(1), 31_002)], noFindings)
  assert.equal(again.failures[0]!.fingerprint, summary.failures[0]!.fingerprint)
  assert.notEqual(summarizeAttempts('kukai', [failedAt(0, 3, disconnectError(6), 1)], noFindings).failures[0]!.fingerprint, summary.failures[0]!.fingerprint)
})

test('a failed attempt without a failed step is still counted', () => {
  const summary = summarizeAttempts('temple', [attempt(0, passed(1), 'failed'), { attempt: 1, workflow: 'failed', error: 'Error: browserType.launchPersistentContext: Timeout 180000ms exceeded.' }], noFindings)
  assert.deepEqual(summary.failures.map(({ step, error, attempts }) => ({ step, error, attempts })), [
    { step: null, error: 'Error: browserType.launchPersistentContext: Timeout <n>ms exceeded.', attempts: [1] },
    { step: null, error: 'No failed step recorded', attempts: [0] }
  ])
})

// Error texts as Playwright 1.64.1 writes them.
const notVisible = (id: string) => 'Error: ' + ansi('expect(') + '\u001b[31mlocator\u001b[39m' + ansi(').') + 'toBeVisible' + ansi('(') + ansi(')') +
  " failed\n\nLocator: getByTestId('" + id + "')\nExpected: visible\nTimeout: 500ms\nError: element(s) not found\n\nCall log:\n" +
  ansi("  - waiting for getByTestId('" + id + "')") + '\n'
const notClicked = (id: string) => 'TimeoutError: locator.click: Timeout 500ms exceeded.\nCall log:\n' + ansi("  - waiting for getByTestId('" + id + "')") + '\n'

test('failures on different elements or values of one step stay apart', () => {
  const groups = (...errors: string[]) => summarizeAttempts('temple', errors.map((error, index) => failedAt(index, 1, error, 900)), noFindings).failures.length
  const [confirm, success] = ['ConfirmPage/SignAction/ConfirmButton', 'Toast/Success'] as const
  assert.equal(groups(notVisible(confirm), notVisible(success)), 2)
  assert.equal(groups(notClicked(confirm), notClicked(success)), 2)
  assert.equal(groups(notVisible(confirm), notVisible(confirm)), 1)
  assert.deepEqual(normalizeError(notVisible(success)).detail, ["Locator: getByTestId('Toast/Success')", 'Expected: visible'])
  const status = (received: number) => 'Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 200\nReceived: ' + received
  assert.equal(groups(status(500), status(404)), 2)
})

test('only the first failed step names the failure', () => {
  const later = attempt(0, [...passed(1), { step: 'sign', status: 'failed', error: 'Error: first' }, { step: 'disconnect', status: 'failed', error: 'Error: later' }], 'failed')
  assert.deepEqual(summarizeAttempts('temple', [later], noFindings).failures.map(({ step, error }) => ({ step, error })), [{ step: 'sign', error: 'Error: first' }])
})

test('a failure outside the recorded steps is named by its stage, cleanup and evidence scan', () => {
  const startup = { attempt: 0, workflow: 'failed', stage: 'wallet-startup', action: null, stepResults: [], cleanupErrors: [], secretScan: { status: 'passed' } }
  const signing = { ...startup, attempt: 1, stage: 'signing', action: 'approve', stepResults: passed(2) }
  const scan = { ...startup, attempt: 2, stage: 'completed', stepResults: passed(4), secretScan: { status: 'failed' }, cleanupErrors: ['Sensitive evidence scan failed'] }
  const summary = summarizeAttempts('maroni', [startup, signing, scan, { ...startup, attempt: 3 }], noFindings)
  assert.deepEqual(summary.failures.map(({ error, detail, attempts }) => ({ error, detail, attempts })), [
    { error: 'No failed step recorded', detail: ['stage: wallet-startup'], attempts: [0, 3] },
    { error: 'No failed step recorded', detail: ['stage: signing', 'action: approve'], attempts: [1] },
    { error: 'No failed step recorded', detail: ['stage: completed', 'cleanup: Sensitive evidence scan failed', 'evidence scan: failed'], attempts: [2] }
  ])
  // A failed scan next to a known step failure is another failure, not one more of the known ones.
  const known = failedAt(0, 2, popupError, 812)
  assert.equal(summarizeAttempts('maroni', [known, { ...known, attempt: 1, secretScan: { status: 'failed' } }], noFindings).failures.length, 2)
  // The workflow is marked as passed before the last screenshot, the cleanup and the scan.
  for (const late of [{ error: 'Error: page.screenshot: Target page has been closed' }, { cleanupErrors: ['Error: close failed'] }, { secretScan: { status: 'failed' } }]) {
    assert.deepEqual(summarizeAttempts('temple', [{ ...attempt(0, passed(4)), ...late }], noFindings).attempts, { total: 1, passed: 0, failed: 1 })
  }
})

test('findings group by class, kind, endpoint and status and keep the raw records untouched', () => {
  const verify = 'https://share.templewallet.com/v1/verify'
  const http = { kind: 'http-error', detail: '404', endpoint: verify, method: 'GET' }
  const echo = { kind: 'console-error', detail: 'Failed to load resource: the server responded with a status of 404 ()', endpoint: verify }
  const favicon = { kind: 'request-failed', detail: 'net::ERR_FILE_NOT_FOUND', endpoint: 'null/favicon.png', method: 'GET' }
  const referral = { kind: 'http-error', detail: '400', endpoint: 'https://share.templewallet.com/v1/referrals-count', method: 'GET' }
  const findings = {
    protocol: [
      { attempt: 0, source: 'contract', finding: { expected: 'micheline', observed: null } },
      { attempt: 1, source: 'contract', finding: { expected: 'micheline', observed: null } },
      { attempt: 1, source: 'wallet', finding: { kind: 'console-error', detail: 'No matching request found!' } }
    ],
    dapp: [{ attempt: 2, source: 'dapp', finding: { kind: 'page-error', detail: 'boom 17' } }],
    walletRequestHandling: [
      { attempt: 0, source: 'wallet', finding: favicon }, { attempt: 2, source: 'wallet', finding: favicon },
      { attempt: 1, source: 'unattributed', finding: { kind: 'page-error', detail: 'third origin', origin: 'https://other.example' } }
    ],
    ambientService: [
      { attempt: 0, source: 'wallet', finding: http, baselined: false }, { attempt: 0, source: 'wallet', finding: echo, baselined: false },
      { attempt: 1, source: 'wallet', finding: http, baselined: false }, { attempt: 1, source: 'wallet', finding: http, baselined: false },
      { attempt: 2, source: 'wallet', finding: referral, baselined: true }
    ]
  }
  const frozen = JSON.stringify(findings)
  const summary = summarizeAttempts('temple', [attempt(0, passed(4)), attempt(1, passed(4)), attempt(2, passed(4))], findings)
  assert.equal(JSON.stringify(findings), frozen)
  assert.deepEqual(summary.findings.map(({ fingerprint: _, ...group }) => group), [
    { class: 'dapp', blocking: true, endpoint: null, status: 'boom <n>', kinds: { 'page-error': 1 }, count: 1, attempts: [2] },
    { class: 'wallet-protocol', blocking: true, endpoint: null, status: 'No matching request found!', kinds: { 'console-error': 1 }, count: 1, attempts: [1] },
    { class: 'wallet-request-handling', blocking: true, endpoint: 'null/favicon.png', status: 'net::ERR_FILE_NOT_FOUND', kinds: { 'request-failed': 2 }, count: 2, attempts: [0, 2] },
    { class: 'ambient-service-unbaselined', blocking: true, endpoint: verify, status: '404', kinds: { 'http-error': 3, 'console-error': 1 }, count: 4, attempts: [0, 1] },
    { class: 'unattributed', blocking: true, endpoint: null, status: 'third origin', kinds: { 'page-error': 1 }, count: 1, attempts: [1] },
    { class: 'contract', blocking: true, endpoint: null, status: 'expected micheline, observed null', kinds: { contract: 2 }, count: 2, attempts: [0, 1] },
    { class: 'ambient-service-baselined', blocking: false, endpoint: 'https://share.templewallet.com/v1/referrals-count', status: '400', kinds: { 'http-error': 1 }, count: 1, attempts: [2] }
  ])
  assert.equal(new Set(summary.findings.map(group => group.fingerprint)).size, summary.findings.length)
  assert.deepEqual(summary.fingerprints, [...summary.findings.map(group => group.fingerprint)].sort())
  // The same wallet file fails under two extension IDs: one group, one fingerprint, raw records untouched.
  const local = (id: string) => ({ kind: 'request-failed', detail: 'net::ERR_FILE_NOT_FOUND', endpoint: 'chrome-extension://' + id.repeat(32) + '/favicon.png', method: 'GET' })
  const moved = summarizeAttempts('temple', [attempt(0, passed(4)), attempt(1, passed(4))], { ...noFindings,
    walletRequestHandling: [{ attempt: 0, source: 'wallet', finding: local('a') }, { attempt: 1, source: 'wallet', finding: local('b') }] })
  assert.deepEqual(moved.findings.map(group => [group.endpoint, group.count, group.attempts]), [['chrome-extension://<extension>/favicon.png', 2, [0, 1]]])
  // Per-attempt counts do not change a fingerprint.
  const once = summarizeAttempts('temple', [attempt(5, passed(4))], { ...noFindings, ambientService: [{ attempt: 5, source: 'wallet', finding: http, baselined: false }] })
  assert.equal(once.findings[0]!.fingerprint, summary.findings[3]!.fingerprint)
  // A review of the ambient baseline changes the class of a finding, not its identity.
  const reviewed = summarizeAttempts('temple', [attempt(5, passed(4))], { ...noFindings, ambientService: [{ attempt: 5, source: 'wallet', finding: http, baselined: true }] })
  assert.equal(reviewed.findings[0]!.class, 'ambient-service-baselined')
  assert.equal(reviewed.findings[0]!.fingerprint, once.findings[0]!.fingerprint)
})

test('the printed summary names each group once', () => {
  const summary = summarizeAttempts('temple', [failedAt(0, 3, disconnectError(6), 29_174), failedAt(1, 3, disconnectError(6), 29_418)], {
    ...noFindings,
    walletRequestHandling: [{ attempt: 0, source: 'wallet', finding: { kind: 'request-failed', detail: 'net::ERR_FILE_NOT_FOUND', endpoint: 'null/favicon.png', method: 'GET' } }]
  })
  assert.deepEqual(describeSummary(summary), [
    'Attempts: 0 of 2 passed',
    'Failure ' + summary.failures[0]!.fingerprint + ': 2 at "disconnect" in attempts 0, 1: Error: expect(received).toEqual(expected) // deep equality | - "status": "passed", | + "status": "pending",',
    'Finding ' + summary.findings[0]!.fingerprint + ': wallet-request-handling null/favicon.png net::ERR_FILE_NOT_FOUND (request-failed 1) in attempt 0'
  ])
  const many = { ...noFindings, dapp: Array.from({ length: 5 }, (_, index) => ({ attempt: 0, source: 'dapp', finding: { kind: 'page-error', detail: 'error ' + 'x'.repeat(index + 1) } })) }
  assert.deepEqual(describeSummary(summarizeAttempts('temple', [], many), 3).slice(-1), ['2 more finding groups are in the report summary'])
})

test('a saved report summarizes to the same groups as its run', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'failure-summary-'))
  try {
    const attempts = [failedAt(0, 3, disconnectError(6), 29_174), attempt(1, passed(4))]
    const findings = { ...noFindings, dapp: [{ attempt: 1, source: 'dapp', finding: { kind: 'page-error', detail: 'boom' } }] }
    writeFileSync(path.join(directory, 'result.json'), JSON.stringify({ wallet: { name: 'Temple' }, lifecycleAttempts: attempts, lifecycle: { findings } }))
    assert.deepEqual(summarizeReport(directory), summarizeAttempts('temple', attempts, findings))
    writeFileSync(path.join(directory, 'result.json'), JSON.stringify({ wallet: 'kukai', attempts, lifecycle: { findings } }))
    assert.deepEqual(summarizeReport(directory), summarizeAttempts('kukai', attempts, findings))
    writeFileSync(path.join(directory, 'result.json'), JSON.stringify({ wallet: 'kukai', status: 'failed' }))
    assert.throws(() => summarizeReport(directory), /no lifecycle attempts/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
