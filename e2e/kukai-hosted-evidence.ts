import type { BrowserContext } from '@playwright/test'
import { createHash } from 'node:crypto'

export function observeKukaiDeployment(context: BrowserContext, origin: string) {
  const observedAt = new Date().toISOString()
  const pending: Promise<void>[] = []
  const resources = new Map<string, { path: string; type: string; sha256: string | null }>()
  context.on('response', response => {
    const url = new URL(response.url())
    const type = response.request().resourceType()
    if (url.origin !== origin || !response.ok() || !['document', 'script', 'stylesheet'].includes(type)) return
    if (type !== 'document' && !/^\/[\w./-]+\.(?:js|css)$/.test(url.pathname)) return
    if (type === 'document' && !['/', '/import'].includes(url.pathname)) return
    const key = type + ':' + url.pathname
    pending.push((async () => {
      const bytes = await response.body().catch(() => null)
      const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null
      resources.set(key + ':' + sha256, { path: url.pathname, type, sha256 })
    })())
  })
  return async () => {
    await Promise.all(pending)
    return {
      origin, observedAt, embeddedBeaconSdk: null,
      resources: [...resources.values()].sort((a, b) => a.path.localeCompare(b.path) || (a.sha256 ?? '').localeCompare(b.sha256 ?? ''))
    }
  }
}
