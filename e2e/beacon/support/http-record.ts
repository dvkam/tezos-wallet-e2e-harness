// The Matrix requests of a peer as its own SDK sees them. A relay that is down and the public
// relays keep no record for us, so the peer keeps one.
export type HttpRecord = {
  method: string
  path: string
  /** The `filter` of a /sync request. */
  filter?: string
  /** The filter ID a relay gave out for an upload. */
  filterId?: string
  status?: number
  error?: string
  startedAt: number
  endedAt: number
}

export function recordFetch(original: typeof fetch, report: (record: HttpRecord) => void): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const filter = url.searchParams.get('filter')
    const request = { method: (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase(), path: url.pathname, ...(filter ? { filter } : {}), startedAt: Date.now() }
    let response: Response
    try { response = await original(input, init) }
    catch (error) {
      report({ ...request, error: error instanceof Error ? error.name + ': ' + error.message : String(error), endedAt: Date.now() })
      throw error
    }
    const record = { ...request, status: response.status, endedAt: Date.now() }
    if (request.method === 'POST' && isFilterUpload(request) && response.ok) {
      // The SDK gets the response at once and reads its own copy of the body.
      void response.clone().json().then((body: { filter_id?: unknown }) => report({ ...record, ...(typeof body.filter_id === 'string' ? { filterId: body.filter_id } : {}) }), () => report(record))
    } else report(record)
    return response
  }
}

const isFilterUpload = (record: Pick<HttpRecord, 'path'>) => /\/user\/[^/]+\/filter$/.test(record.path)

/** What is wrong when a peer was to upload a sync filter and use it. */
export function filterUseProblems(name: string, http: readonly HttpRecord[]) {
  const uploads = http.filter(record => record.method === 'POST' && isFilterUpload(record) && record.status === 200 && record.filterId !== undefined)
  if (uploads.length === 0) return ['the ' + name + ' uploaded no sync filter']
  const used = http.some(record => record.path.endsWith('/sync') && record.status === 200 && uploads.some(upload => upload.filterId === record.filter && upload.endedAt <= record.endedAt))
  return used ? [] : ['no answered /sync request of the ' + name + ' named its filter']
}

/** The messages a peer tried to send and that failed between two moments. */
export const failedSends = (http: readonly HttpRecord[], from: number, to: number) =>
  http.filter(record => record.method === 'PUT' && /\/rooms\/[^/]+\/send\/m\.room\.message\//.test(record.path) && record.error !== undefined && record.endedAt >= from && record.endedAt < to).length
