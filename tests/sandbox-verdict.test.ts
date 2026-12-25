import assert from 'node:assert/strict'
import { test } from 'node:test'
import { consoleOrigin, observeSandboxHealth } from '../e2e/sandbox-health.ts'
import { sandboxVerdict } from '../scripts/sandbox-verdict.ts'
import baseline from '../baseline.json' with { type: 'json' }

test('retains a confirmed transfer alongside dApp and wallet health findings', () => {
  const transfer = {
    workflow: 'passed', transfer: 'passed',
    health: { scope: 'post-onboarding', unattributed: [], dapp: { status: 'clean', findings: [], canceledRequests: [] }, wallet: { status: 'degraded', findings: [{ detail: '429' }], canceledRequests: [] } }
  }
  const result = sandboxVerdict(transfer, 'transfer')
  assert.equal(result.status, 'workflow-passed-with-wallet-findings')
  assert.equal(result.transfer, 'passed')
  assert.deepEqual(result.health, transfer.health)
  const withDappError = { ...transfer, health: { ...transfer.health, dapp: { status: 'failed', findings: ['error'], canceledRequests: [] } } }
  assert.equal(sandboxVerdict(withDappError, 'transfer').status, 'workflow-passed-with-dapp-errors')
})

test('requires health evidence and the requested operation outcome for a workflow pass', () => {
  const result = { workflow: 'passed', transfer: 'not-run', health: null }
  assert.throws(() => sandboxVerdict(result, 'network'), /does not prove/)
  assert.throws(() => sandboxVerdict(result, 'transfer'), /does not prove/)
  assert.equal(sandboxVerdict({ ...result, workflow: 'failed' }, 'network').status, 'failed')
})

test('cannot report clean health alongside recorded errors', () => {
  assert.throws(() => sandboxVerdict({
    workflow: 'passed', transfer: 'not-run',
    health: { scope: 'post-onboarding', unattributed: [], dapp: { status: 'clean', findings: [{ detail: 'error' }], canceledRequests: [] }, wallet: { status: 'clean', findings: [], canceledRequests: [] } }
  }, 'network'), /status disagrees/)
})

test('keeps a cancellation visible without counting it as a health failure', () => {
  const canceledRequests = [{ detail: 'net::ERR_ABORTED' }]
  const result = sandboxVerdict({
    workflow: 'passed', transfer: 'not-run',
    health: {
      scope: 'post-onboarding',
      unattributed: [],
      dapp: { status: 'clean', findings: [], canceledRequests: [] },
      wallet: { status: 'clean', findings: [], canceledRequests }
    }
  }, 'network', baseline.wallet.sha256)
  assert.equal(result.status, 'workflow-passed')
  assert.deepEqual(result.health?.wallet.canceledRequests, canceledRequests)
})

test('attributes Temple content-script errors to the wallet on a dApp page', () => {
  const wallet = 'chrome-extension://' + 'a'.repeat(32)
  const dapp = 'http://127.0.0.1:19000'
  assert.equal(consoleOrigin(wallet, { page: dapp, source: wallet + '/scripts/main.js' }), wallet)
  assert.equal(consoleOrigin(wallet, { page: dapp, source: 'https://example.org/script.js' }), dapp)
  assert.equal(consoleOrigin(wallet, { worker: wallet + '/worker.js', source: '' }), wallet)
})

test('third-origin and unknown-origin observer findings prevent a clean sandbox verdict', () => {
  const handlers = new Map<string, (value: unknown) => void>()
  const context = { on: (event: string, handler: (value: unknown) => void) => { handlers.set(event, handler) } }
  const health = observeSandboxHealth(context as never, 'http://127.0.0.1:1234', 'chrome-extension://' + 'a'.repeat(32))
  const origin = 'https://other.example'
  handlers.get('weberror')!({ page: () => ({ url: () => origin + '/page' }), error: () => new Error('third origin') })
  const summary = health()
  assert.equal(summary.dapp.status, 'clean')
  assert.equal(summary.wallet.status, 'clean')
  const third = { kind: 'page-error', detail: 'third origin', origin }
  const evidence = { workflow: 'passed', transfer: 'not-run', health: summary }
  const verdict = sandboxVerdict(evidence, 'network')
  assert.equal(verdict.status, 'workflow-passed-with-unattributed-findings')
  assert.deepEqual(verdict.health?.unattributed, [third])
  handlers.get('requestfailed')!({
    serviceWorker: () => null, frame: () => ({ url: () => 'about:blank' }),
    isNavigationRequest: () => false, url: () => origin + '/rpc?query=hidden',
    failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }), method: () => 'GET'
  })
  assert.deepEqual(health().unattributed, [third, {
    kind: 'request-failed', detail: 'net::ERR_CONNECTION_REFUSED', endpoint: origin + '/rpc', method: 'GET'
  }])
})

test('a failed request for a file inside the wallet extension keeps its real address', () => {
  const handlers = new Map<string, (value: unknown) => void>()
  const context = { on: (event: string, handler: (value: unknown) => void) => { handlers.set(event, handler) } }
  const wallet = 'chrome-extension://' + 'a'.repeat(32)
  const health = observeSandboxHealth(context as never, 'http://127.0.0.1:1234', wallet)
  handlers.get('requestfailed')!({
    serviceWorker: () => null, frame: () => ({ url: () => wallet + '/confirm.html' }),
    isNavigationRequest: () => false, url: () => wallet + '/favicon.png?size=32',
    failure: () => ({ errorText: 'net::ERR_FILE_NOT_FOUND' }), method: () => 'GET'
  })
  handlers.get('console')!({
    type: () => 'error', text: () => 'Failed to load resource: net::ERR_FILE_NOT_FOUND',
    worker: () => null, page: () => ({ url: () => wallet + '/confirm.html' }), location: () => ({ url: wallet + '/favicon.ico' })
  })
  // The address used to read "null/favicon.png": URL.origin is "null" outside http and https.
  assert.deepEqual(health().wallet.findings, [
    { kind: 'request-failed', detail: 'net::ERR_FILE_NOT_FOUND', endpoint: wallet + '/favicon.png', method: 'GET' },
    { kind: 'console-error', detail: 'Failed to load resource: net::ERR_FILE_NOT_FOUND', endpoint: wallet + '/favicon.ico' }
  ])
})
