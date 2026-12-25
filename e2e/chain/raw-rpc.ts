import { setTimeout as sleep } from 'node:timers/promises'

// Plain fetch against the node. No Taquito code runs here, so these answers can judge the SDK.

export class RawRpcError extends Error {
  readonly status: number
  readonly body: string
  constructor(status: number, path: string, body: string) {
    super('Raw RPC ' + status + ' at ' + path)
    this.name = 'RawRpcError'
    this.status = status
    this.body = body
  }
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type RawOperationResult = { status?: string; errors?: { id?: string }[]; [key: string]: unknown }
export type RawContent = {
  kind: string
  metadata?: {
    operation_result?: RawOperationResult
    internal_operation_results?: { kind: string; tag?: string; result?: RawOperationResult; [key: string]: unknown }[]
    [key: string]: unknown
  }
  [key: string]: unknown
}
export type RawOperation = { hash: string; branch: string; contents: RawContent[]; signature?: string }
export type IncludedOperation = { level: number; block: string; operation: RawOperation }

const managerPass = 3
const head = '/chains/main/blocks/head'

export function stripProtocol(id: string | undefined) {
  return (id ?? '').replace(/^proto\.[^.]+\./, 'proto.')
}

export function summarizeReceipt(operation: RawOperation) {
  return operation.contents.map(content => {
    const result = content.metadata?.operation_result
    return {
      kind: content.kind,
      status: result?.status ?? null,
      errors: (result?.errors ?? []).map(error => stripProtocol(error.id)),
      internal: (content.metadata?.internal_operation_results ?? []).map(internal => ({
        kind: internal.kind,
        status: internal.result?.status ?? null,
        ...(internal.tag === undefined ? {} : { tag: internal.tag })
      }))
    }
  })
}

export function createRawRpc(base: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('Raw RPC needs a loopback origin')
  async function request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    // The node sometimes closes a pooled connection. Every call here is a read or a simulation,
    // so a request that never got an HTTP answer is sent again. An HTTP status is never retried.
    let response: Response | undefined
    for (let attempt = 0; !response; attempt++) {
      try {
        response = await fetch(base + path, {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
          ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
        })
      } catch (error) {
        if (attempt >= 3 || !(error instanceof TypeError)) throw error
        await sleep(150)
      }
    }
    const text = await response.text()
    if (!response.ok) throw new RawRpcError(response.status, path, text)
    return JSON.parse(text) as Json
  }
  const get = (path: string) => request('GET', path)
  const post = (path: string, body: unknown) => request('POST', path, body)

  async function level(block = 'head') {
    const header = await get('/chains/main/blocks/' + block + '/header') as { level: number }
    return header.level
  }
  async function waitForLevel(target: number, timeoutMs = 90_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const current = await level()
      if (current >= target) return current
      if (Date.now() > deadline) throw new Error('The chain did not reach level ' + target)
      await sleep(400)
    }
  }
  // Resolves just after a new head appears, so a caller has most of a block interval to itself.
  async function waitForFreshHead() {
    return waitForLevel(await level() + 1)
  }
  async function operationAt(blockLevel: number, hash: string): Promise<IncludedOperation | undefined> {
    const hashes = await get('/chains/main/blocks/' + blockLevel + '/operation_hashes/' + managerPass) as string[]
    const index = hashes.indexOf(hash)
    if (index < 0) return undefined
    const operation = await get('/chains/main/blocks/' + blockLevel + '/operations/' + managerPass + '/' + index) as RawOperation
    if (operation.hash !== hash) throw new Error('The node returned another operation for ' + hash)
    const block = await get('/chains/main/blocks/' + blockLevel + '/hash') as string
    return { level: blockLevel, block, operation }
  }
  // Scans blocks from `from` until the operation shows up in a manager pass.
  async function findOperation(hash: string, from: number, timeoutMs = 60_000): Promise<IncludedOperation> {
    const deadline = Date.now() + timeoutMs
    let next = from
    for (;;) {
      const current = await level()
      for (; next <= current; next++) {
        const found = await operationAt(next, hash)
        if (found) return found
      }
      if (Date.now() > deadline) throw new Error('Operation ' + hash + ' was not included from level ' + from)
      await sleep(400)
    }
  }
  // True when no block in [from, to] holds the operation.
  async function absentBetween(hash: string, from: number, to: number) {
    for (let current = from; current <= to; current++) {
      if (await operationAt(current, hash)) return false
    }
    return true
  }
  const contract = (address: string, block = 'head') => '/chains/main/blocks/' + block + '/context/contracts/' + address
  return {
    base, get, post, level, waitForLevel, waitForFreshHead, findOperation, absentBetween, operationAt,
    async balance(address: string, block = 'head') { return BigInt(await get(contract(address, block) + '/balance') as string) },
    async counter(address: string) { return BigInt(await get(contract(address) + '/counter') as string) },
    async managerKey(address: string) { return await get(contract(address) + '/manager_key') as string | null },
    async delegate(address: string) {
      try { return await get(contract(address) + '/delegate') as string | null }
      catch (error) { if (error instanceof RawRpcError && error.status === 404) return null; throw error }
    },
    async storage(address: string, block = 'head') { return get(contract(address, block) + '/storage') },
    async script(address: string) { return get(contract(address) + '/script') },
    // The node answers for every implicit address, so an implicit account exists once it holds funds.
    async exists(address: string) {
      if (address.startsWith('tz')) return BigInt(await get(contract(address) + '/balance') as string) > 0n
      try { await get(contract(address)); return true }
      catch (error) { if (error instanceof RawRpcError && error.status === 404) return false; throw error }
    },
    async chainId() { return await get('/chains/main/chain_id') as string },
    async mempoolFilter() {
      return await get('/chains/main/mempool/filter?include_default=true') as {
        minimal_fees: string; minimal_nanotez_per_gas_unit: [string, string]; minimal_nanotez_per_byte: [string, string]
      }
    },
    async pendingHashes() {
      const pending = await get('/chains/main/mempool/pending_operations?version=2') as { validated?: { hash: string }[] }
      return (pending.validated ?? []).map(entry => entry.hash)
    },
    async packData(data: unknown, type: unknown) {
      const { packed } = await post(head + '/helpers/scripts/pack_data', { data, type }) as { packed: string }
      return packed
    },
    async forgeOperation(branch: string, contents: unknown[]) {
      return await post(head + '/helpers/forge/operations', { branch, contents }) as string
    },
    async runScriptView(contractAddress: string, view: string, input: unknown) {
      const { data } = await post(head + '/helpers/scripts/run_script_view', {
        contract: contractAddress, view, input, chain_id: await get('/chains/main/chain_id'), unparsing_mode: 'Readable'
      }) as { data: unknown }
      return data
    },
    async bigMapValue(id: string, expr: string) {
      try { return await get(head + '/context/big_maps/' + id + '/' + expr) }
      catch (error) { if (error instanceof RawRpcError && error.status === 404) return undefined; throw error }
    }
  }
}
export type RawRpc = ReturnType<typeof createRawRpc>
