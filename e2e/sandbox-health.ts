import type { BrowserContext, Page, Request } from '@playwright/test'

export type HealthFinding = {
  kind: 'console-error' | 'page-error' | 'http-error' | 'request-failed' | 'request-canceled'
  detail: string
  endpoint?: string
  method?: string
}
type Finding = HealthFinding

export type HealthSideSummary<TFinding = unknown> = {
  status: 'clean' | 'failed' | 'degraded'
  findings: TFinding[]
  canceledRequests: TFinding[]
}

export type HealthSnapshot<TFinding = unknown> = {
  scope: string
  dapp: HealthSideSummary<TFinding>
  wallet: HealthSideSummary<TFinding>
  unattributed?: unknown[]
  rpc?: HealthSideSummary<TFinding>
}

export function observeExternalEndpoints(target: BrowserContext | Page) {
  const endpoints = new Set<string>()
  target.on('request', request => {
    const url = URL.parse(request.url())
    if (url?.protocol === 'https:') endpoints.add(url.origin + url.pathname)
  })
  return () => [...endpoints].sort()
}

export function attachPageHealth(
  page: Page,
  record: (detail:
    | { kind: 'pageerror' | 'console'; message: string; url?: string }
    | { kind: 'http'; url: string; status: number; method?: string }
    | { kind: 'network'; url: string; error: string | null; method?: string }
  ) => void,
  options: { redact?: (text: string) => string; onExternalEndpoint?: (endpoint: string) => void } = {}
) {
  const redact = options.redact ?? ((text: string) => text)
  page.on('pageerror', error => {
    record({ kind: 'pageerror', message: redact(error.message) })
  })
  page.on('console', message => {
    if (message.type() !== 'error') return
    const url = URL.parse(message.location().url)
    record({
      kind: 'console',
      message: redact(message.text()),
      ...(url ? { url: redact(url.origin + url.pathname) } : {})
    })
  })
  page.on('response', response => {
    if (response.status() < 400) return
    const url = new URL(response.url())
    record({
      kind: 'http',
      url: url.origin + url.pathname,
      status: response.status(),
      method: response.request().method()
    })
  })
  page.on('requestfailed', request => {
    const url = new URL(request.url())
    record({
      kind: 'network',
      url: url.origin + url.pathname,
      error: request.failure()?.errorText ?? null,
      method: request.method()
    })
  })
  if (options.onExternalEndpoint) {
    const onEndpoint = options.onExternalEndpoint
    page.on('request', request => {
      const url = URL.parse(request.url())
      if (url?.protocol === 'https:') onEndpoint(url.origin + url.pathname)
    })
  }
}

export function requestOrigin(request: Request): string | undefined {
  const worker = request.serviceWorker()
  if (worker) return originOf(worker.url())
  try {
    const origin = originOf(request.frame().url())
    if (origin) return origin
  } catch {
    // A navigation can start before Chromium creates its frame.
  }
  return request.isNavigationRequest() ? originOf(request.url()) : undefined
}

function originOf(value: string | undefined): string | undefined {
  if (!value) return
  const url = URL.parse(value)
  if (!url || url.origin === 'null' && url.protocol !== 'chrome-extension:') return
  return url.protocol === 'chrome-extension:' ? 'chrome-extension://' + url.host : url.origin
}

export function consoleOrigin(extensionOrigin: string, urls: {
  worker?: string
  page?: string
  source: string
}) {
  const source = originOf(urls.source)
  return originOf(urls.worker) ?? (source === extensionOrigin ? source : originOf(urls.page) ?? source)
}

// Requests to rpcOrigin (a harness-owned RPC gateway) are RPC health, not a dApp or wallet failure.
export function observeSandboxHealth(context: BrowserContext, appOrigin: string, extensionOrigin: string, scope = 'post-onboarding', rpcOrigin?: string) {
  const dapp: Finding[] = []
  const wallet: Finding[] = []
  const rpc: Finding[] = []
  const unattributed: (Finding & { origin?: string })[] = []

  function record(origin: string | undefined, finding: Finding) {
    if (origin === appOrigin) dapp.push(finding)
    if (origin === extensionOrigin) wallet.push(finding)
    if (origin !== appOrigin && origin !== extensionOrigin) unattributed.push(origin ? { ...finding, origin } : finding)
  }

  function recordRequest(request: Request, finding: Finding) {
    if (rpcOrigin && URL.parse(request.url())?.origin === rpcOrigin) rpc.push(finding)
    else record(requestOrigin(request), finding)
  }

  function endpoint(address: string) {
    const url = URL.parse(address)
    if (!url) return
    // URL.origin is "null" outside http and https. Keep the scheme and host of an extension address.
    return (url.origin === 'null' ? url.protocol + '//' + url.host : url.origin) + url.pathname
  }

  context.on('console', message => {
    if (message.type() !== 'error') return
    const origin = consoleOrigin(extensionOrigin, {
      worker: message.worker()?.url(),
      page: message.page()?.url(),
      source: message.location().url
    })
    record(origin, { kind: 'console-error', detail: message.text(), endpoint: endpoint(message.location().url) })
  })
  context.on('weberror', error => {
    record(originOf(error.page()?.url()), { kind: 'page-error', detail: error.error().message })
  })
  context.on('response', response => {
    if (response.status() < 400) return
    const request = response.request()
    recordRequest(request, {
      kind: 'http-error', detail: String(response.status()), endpoint: endpoint(request.url()), method: request.method()
    })
  })
  context.on('requestfailed', request => {
    const detail = request.failure()?.errorText
    if (!detail) return
    recordRequest(request, {
      kind: detail === 'net::ERR_ABORTED' ? 'request-canceled' : 'request-failed',
      detail,
      endpoint: endpoint(request.url()), method: request.method()
    })
  })

  function summarize(events: Finding[], failure: 'failed' | 'degraded'): HealthSideSummary<Finding> {
    const findings = events.filter(event => event.kind !== 'request-canceled')
    const canceledRequests = events.filter(event => event.kind === 'request-canceled')
    return { status: findings.length ? failure : 'clean', findings, canceledRequests }
  }

  return () => ({
    scope,
    dapp: summarize(dapp, 'failed'),
    wallet: summarize(wallet, 'degraded'),
    unattributed: [...unattributed],
    ...(rpcOrigin ? { rpc: summarize(rpc, 'degraded') } : {})
  })
}
