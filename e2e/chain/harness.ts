import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import type { TezosToolkit } from '@taquito/taquito'
import { startTezbox } from '../tezbox.ts'
import { describeError } from './errors.ts'
import { startFaultProxy, type FaultProxy } from './fault-proxy.ts'
import { missingFeatureProblem, type Feature } from './features.ts'
import { deterministicSecretKey, type Curve } from './keys.ts'
import { createRawRpc, summarizeReceipt, type IncludedOperation, type RawRpc } from './raw-rpc.ts'
import { sdk, type Sdk } from './sdk.ts'

export const bootstrap = {
  alice: 'tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb',
  bob: 'tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6',
  baker1: 'tz1faswCTDciRzE4oJ9jn2Vm2dvjeyA9fUzU',
  baker2: 'tz1gjaF81ZRRvdzjobyfVNsAeSC6PScjfQwN'
} as const

export type Account = {
  name: string
  curve: Curve
  secretKey: string
  tez: number
  address: string
  publicKey: string
  // Set when this lane's signer cannot load the key. Address and public key are then empty.
  unavailable?: string
}
export type Check = { name: string; ok: boolean; detail?: string }
export type CaseStatus = 'passed' | 'failed' | 'error'
export type CaseResult = {
  id: string
  status: CaseStatus
  checks: Check[]
  // Compared between lanes. Must be the same on every run of one lane.
  observation: Record<string, unknown>
  // Raw values for a reader: hashes, levels, fees. Not compared.
  evidence: Record<string, unknown>
  durationMs: number
  error?: string
}
export type Included = IncludedOperation & { summary: ReturnType<typeof summarizeReceipt> }
type Confirmable = { hash: string; confirmation(confirmations?: number): Promise<unknown> }

export type CaseContext = {
  id: string
  // The dependency lane the installed SDK belongs to.
  lane: string
  sdk: Sdk
  raw: RawRpc
  rpcUrl: string
  accounts: Record<string, Account>
  observation: Record<string, unknown>
  evidence: Record<string, unknown>
  check(name: string, ok: boolean, detail?: unknown): void
  equal(name: string, actual: unknown, expected: unknown): void
  // Call when the installed SDK lacks a feature. Fails the case unless the lane's version is pinned as not having it.
  lacks(feature: Feature, detail?: unknown): void
  toolkit(account?: Account, rpcUrl?: string): TezosToolkit
  proxy(): Promise<FaultProxy>
  exec(command: readonly string[], timeout?: number): Promise<string>
  octez(...args: string[]): Promise<string>
  // Waits for one confirmation through Taquito, then reads the receipt from the node.
  included(operation: Confirmable, fromLevel: number): Promise<Included>
  // Checks that every content of the receipt the node stores is applied.
  applied(name: string, operation: Confirmable, fromLevel: number, kinds: readonly string[]): Promise<Included>
}
export type ChainCase = {
  id: string
  title: string
  accounts?: Record<string, { curve?: Curve; tez: number }>
  // Runs alone, after the other cases, because it disturbs the node or needs exact timing.
  exclusive?: boolean
  timeoutMs?: number
  run(context: CaseContext): Promise<void>
}

function text(value: unknown) {
  if (typeof value === 'string') return value
  return JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item)
}

// Reduces a value to plain JSON so numbers, BigNumber-free strings and bigints compare by content.
function plain(value: unknown): unknown {
  const json = JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item)
  return json === undefined ? null : JSON.parse(json)
}

async function deriveAccount(name: string, curve: Curve, tez: number): Promise<Account> {
  const secretKey = deterministicSecretKey(name, curve)
  try {
    const signer = new sdk.signer.InMemorySigner(secretKey)
    return { name, curve, secretKey, tez, address: await signer.publicKeyHash(), publicKey: await signer.publicKey() }
  } catch (error) {
    return { name, curve, secretKey, tez, address: '', publicKey: '', unavailable: describeError(error).class }
  }
}

export async function runCases(cases: readonly ChainCase[], options: {
  runId: string
  lane: string
  concurrency?: number
  log?: (line: string) => void
}) {
  const log = options.log ?? (line => console.log(line))
  const ids = new Set<string>()
  for (const entry of cases) {
    if (ids.has(entry.id)) throw new Error('Duplicate case id: ' + entry.id)
    ids.add(entry.id)
  }
  const tezbox = await startTezbox({ wallet: 'chain', runId: options.runId, lifetimeSeconds: 3600 })
  const results: CaseResult[] = []
  try {
    const raw = createRawRpc(tezbox.upstream)
    const octez = (...args: string[]) => tezbox.exec(['octez-client', '--endpoint', 'http://127.0.0.1:8732', ...args], 120_000)

    const accounts = new Map<string, Record<string, Account>>()
    const funded: Account[] = []
    for (const entry of cases) {
      const own: Record<string, Account> = {}
      for (const [name, spec] of Object.entries(entry.accounts ?? {})) {
        const account = await deriveAccount(entry.id + '/' + name, spec.curve ?? 'ed25519', spec.tez)
        own[name] = account
        if (!account.unavailable && account.tez > 0) funded.push(account)
      }
      accounts.set(entry.id, own)
    }
    // octez-client funds every account from alice, 40 per operation, so the SDK under test is not involved.
    for (let index = 0; index < funded.length; index += 40) {
      const batch = funded.slice(index, index + 40)
      await octez('--wait', 'none', 'multiple', 'transfers', 'from', 'alice', 'using',
        JSON.stringify(batch.map(account => ({ destination: account.address, amount: String(account.tez) }))),
        '--burn-cap', '20')
      const deadline = Date.now() + 90_000
      for (;;) {
        const balances = await Promise.all(batch.map(account => raw.balance(account.address)))
        if (balances.every((balance, position) => balance === BigInt(batch[position]!.tez) * 1_000_000n)) break
        if (Date.now() > deadline) throw new Error('octez-client did not fund the case accounts')
        await sleep(500)
      }
    }
    log('Funded ' + funded.length + ' accounts on ' + tezbox.upstream)

    async function runOne(entry: ChainCase): Promise<CaseResult> {
      const started = Date.now()
      const checks: Check[] = []
      const observation: Record<string, unknown> = {}
      const evidence: Record<string, unknown> = {}
      const proxies: FaultProxy[] = []
      const check = (name: string, ok: boolean, detail?: unknown) => {
        checks.push({ name, ok, ...(detail === undefined ? {} : { detail: text(detail).slice(0, 600) }) })
      }
      const included = async (operation: Confirmable, fromLevel: number): Promise<Included> => {
        await operation.confirmation(1)
        const found = await raw.findOperation(operation.hash, fromLevel)
        return { ...found, summary: summarizeReceipt(found.operation) }
      }
      const context: CaseContext = {
        id: entry.id, lane: options.lane, sdk, raw, rpcUrl: tezbox.upstream, accounts: accounts.get(entry.id) ?? {}, observation, evidence, check,
        lacks(feature, detail) {
          const problem = missingFeatureProblem(options.lane, feature)
          check('the installed Taquito has every feature its lane requires: ' + feature, problem === undefined,
            problem === undefined ? undefined : problem + (detail === undefined ? '' : ' (' + text(detail) + ')'))
        },
        equal(name, actual, expected) {
          const ok = isDeepStrictEqual(plain(actual), plain(expected))
          check(name, ok, ok ? undefined : 'got ' + text(actual) + ', expected ' + text(expected))
        },
        toolkit(account, rpcUrl = tezbox.upstream) {
          const toolkit = new sdk.taquito.TezosToolkit(rpcUrl)
          toolkit.setProvider({ config: { confirmationPollingTimeoutSecond: 90 } })
          if (account) toolkit.setSignerProvider(new sdk.signer.InMemorySigner(account.secretKey))
          return toolkit
        },
        async proxy() {
          const proxy = await startFaultProxy(tezbox.upstream)
          proxies.push(proxy)
          return proxy
        },
        exec: tezbox.exec,
        octez,
        included,
        async applied(name, operation, fromLevel, kinds) {
          const found = await included(operation, fromLevel)
          context.equal(name + ': the node stores ' + kinds.join(' + ') + ', all applied',
            found.summary.map(content => [content.kind, content.status]), kinds.map(kind => [kind, 'applied']))
          return found
        }
      }
      let status: CaseStatus
      let failure: string | undefined
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          entry.run(context),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Case timed out')), entry.timeoutMs ?? 240_000)
          })
        ])
        if (!checks.length) { status = 'failed'; failure = 'The case made no check' }
        else status = checks.every(item => item.ok) ? 'passed' : 'failed'
      } catch (error) {
        status = 'error'
        failure = describeError(error).class + ': ' + (error instanceof Error ? error.message : String(error)).slice(0, 800)
      } finally {
        clearTimeout(timer)
        for (const proxy of proxies) await proxy.close().catch(() => undefined)
      }
      const result: CaseResult = {
        id: entry.id, status, checks, observation, evidence, durationMs: Date.now() - started,
        ...(failure ? { error: failure } : {})
      }
      log('[' + status + '] ' + entry.id + ' in ' + (result.durationMs / 1000).toFixed(1) + ' s' + (failure ? ': ' + failure : ''))
      for (const item of checks.filter(item => !item.ok)) log('    failed check: ' + item.name + (item.detail ? ' (' + item.detail + ')' : ''))
      return result
    }

    const shared = cases.filter(entry => !entry.exclusive)
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const entry = shared[cursor++]
        if (!entry) return
        results.push(await runOne(entry))
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, worker))
    for (const entry of cases.filter(item => item.exclusive)) results.push(await runOne(entry))

    const order = new Map(cases.map((entry, index) => [entry.id, index]))
    results.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
    const header = await raw.get('/chains/main/blocks/head/header') as { level: number; protocol: string }
    return {
      results,
      chain: { image: tezbox.image, chainId: await raw.chainId(), protocol: header.protocol, finalLevel: header.level }
    }
  } catch (error) {
    await tezbox.logs().then(logs => log(logs.slice(-3000)), () => undefined)
    throw error
  } finally {
    await tezbox.close()
  }
}
