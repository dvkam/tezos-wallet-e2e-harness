import { isDeepStrictEqual } from 'node:util'
import type { TezosToolkit } from '@taquito/taquito'
import { contracts } from '../contracts.ts'
import { describeError, type ErrorRecord } from '../errors.ts'
import type { Account, CaseContext, Included } from '../harness.ts'
import { base58Encode } from '../keys.ts'
import { summarizeReceipt, type RawContent } from '../raw-rpc.ts'

export const sinkInit = { prim: 'Pair', args: [{ int: '0' }, { prim: 'Pair', args: [{ bytes: '' }, { string: '' }] }] }
export const allocationBurnMutez = 257n * 250n
export const zeroSignature = base58Encode('sig', new Uint8Array(64))

type Confirmable = { hash: string; confirmation(confirmations?: number): Promise<unknown> }

// The node returns the sections of a script in its own order, so compare them as a set.
export function scriptSections(code: unknown) {
  return (code as unknown[]).map(section => JSON.stringify(section)).sort()
}

// The node stores `Pair a (Pair b c)` and returns `Pair a b c` after the first update.
export function comb(value: unknown): unknown[] {
  const pair = value as { prim?: string; args?: unknown[] }
  if (pair?.prim !== 'Pair' || !pair.args) return [value]
  return [...pair.args.slice(0, -1), ...comb(pair.args.at(-1))]
}
export async function sinkState(context: CaseContext, address: string) {
  const [counter, blob, text] = comb(await context.raw.storage(address)) as [{ int: string }, { bytes: string }, { string: string }]
  return { counter: counter.int, blob: blob.bytes, text: text.string }
}

// The node serves a contract's script in two forms. `/context/contracts/<address>` normalises it
// to readable Micheline: pairs as combs, addresses as strings. `/context/contracts/<address>/script`
// returns it as stored. Says which of the node's answers the script of an abstraction equals.
export async function scriptForm(context: CaseContext, address: string, script: { code: unknown; storage: unknown }) {
  const whole = (await context.raw.get('/chains/main/blocks/head/context/contracts/' + address) as { script: { code: unknown; storage: unknown } }).script
  const stored = await context.raw.script(address) as { code: unknown; storage: unknown }
  const current = await context.raw.storage(address)
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown
  const same = (left: unknown, right: unknown) => isDeepStrictEqual(plain(left), plain(right))
  const matches = (value: unknown, options: [string, unknown][]) => options.filter(([, other]) => same(value, other)).map(([name]) => name)
  return {
    storage: matches(script.storage, [['contract', whole.storage], ['script', stored.storage], ['storage', current]]),
    code: matches(script.code, [['contract', whole.code], ['script', stored.code]]),
    theNodeFormsDiffer: { storage: !same(whole.storage, stored.storage), code: !same(whole.code, stored.code) }
  }
}

// 'reveal' comes first when the node has no manager key for the account yet.
export async function kindsFor(context: CaseContext, account: Account, kinds: readonly string[]) {
  return (await context.raw.managerKey(account.address)) === null ? ['reveal', ...kinds] : [...kinds]
}

export async function sendApplied<T extends Confirmable>(
  context: CaseContext, account: Account, label: string, kinds: readonly string[], send: () => Promise<T>
): Promise<{ operation: T; found: Included }> {
  const expected = await kindsFor(context, account, kinds)
  const start = await context.raw.level()
  const operation = await send()
  const found = await context.applied(label, operation, start, expected)
  return { operation, found }
}

export function resultOf(content: RawContent | undefined) {
  return (content?.metadata?.operation_result ?? {}) as {
    status?: string; consumed_milligas?: string; paid_storage_size_diff?: string; storage_size?: string
    originated_contracts?: string[]; allocated_destination_contract?: boolean; errors?: { id?: string; with?: unknown }[]
  }
}

// Fee, limits and consumption of each content, read from the node.
export function costs(found: Included) {
  return found.operation.contents.map(content => {
    const result = resultOf(content)
    return {
      kind: content.kind,
      fee: String(content.fee),
      gasLimit: String(content.gas_limit),
      storageLimit: String(content.storage_limit),
      consumedMilligas: result.consumed_milligas ?? null,
      paidStorageSizeDiff: result.paid_storage_size_diff ?? '0'
    }
  })
}

export async function originateSink(context: CaseContext, account: Account, tezos: TezosToolkit, label = 'sink origination') {
  const { operation, found } = await sendApplied(context, account, label, ['origination'],
    () => tezos.contract.originate({ code: contracts.sink.code, init: sinkInit }))
  const address = resultOf(found.operation.contents.at(-1)).originated_contracts?.[0] ?? ''
  context.equal(label + ': Taquito reports the address the node originated', operation.contractAddress, address)
  return { address, found, operation }
}

// The node's own simulation of one call, used to learn what a failing contract returns.
export async function simulateCall(context: CaseContext, source: Account, destination: string, entrypoint: string, value: unknown) {
  return resultOf(await simulateContent(context, source, destination, entrypoint, value))
}

// The same simulation with everything the node says about the call, internal operations included.
export async function simulateContent(context: CaseContext, source: Account, destination: string, entrypoint: string, value: unknown) {
  const counter = (await context.raw.counter(source.address) + 1n).toString()
  const branch = await context.raw.get('/chains/main/blocks/head/hash') as string
  const answer = await context.raw.post('/chains/main/blocks/head/helpers/scripts/run_operation', {
    operation: {
      branch,
      contents: [{
        kind: 'transaction', source: source.address, fee: '0', counter, gas_limit: '100000', storage_limit: '1000',
        amount: '0', destination, parameters: { entrypoint, value }
      }],
      signature: zeroSignature
    },
    chain_id: await context.raw.chainId()
  }) as { contents: RawContent[] }
  return answer.contents[0]
}

// Runs an SDK call the node will not apply and checks that it left no trace on the chain.
// When Taquito sends the operation anyway, the record says what the node did with it.
export async function expectRejected(
  context: CaseContext, account: Account, label: string, send: () => Promise<unknown>, options: { mustThrow?: boolean } = {}
): Promise<ErrorRecord | { thrown: false; onChain: unknown }> {
  const counter = await context.raw.counter(account.address)
  const balance = await context.raw.balance(account.address)
  const start = await context.raw.level()
  let record: ErrorRecord | { thrown: false; onChain: unknown }
  try {
    const sent = await send() as { hash?: string; opHash?: string; status?: unknown }
    const hash = sent.hash ?? sent.opHash
    context.evidence[label + ' sent'] = hash ?? null
    const found = hash ? await context.raw.findOperation(hash, start, 20_000).catch(() => undefined) : undefined
    // When the operation is in a block after all, the status Taquito shows the caller must be the
    // one the node stores. Only the contract API has it at hand without waiting.
    if (found && typeof sent.status === 'string') {
      context.equal(label + ': Taquito reports the status the node stores', sent.status,
        summarizeReceipt(found.operation).find(content => content.kind !== 'reveal')?.status)
    }
    record = {
      thrown: false,
      onChain: found
        ? summarizeReceipt(found.operation).map(content => ({ kind: content.kind, status: content.status, errors: content.errors }))
        : 'not included'
    }
  } catch (error) {
    record = describeError(error)
    context.evidence[label + ' message'] = error instanceof Error ? error.message.slice(0, 1500) : String(error)
  }
  if (options.mustThrow !== false) context.check(label + ': Taquito refuses to send it', record.thrown, record)
  // Give a wrongly injected operation two blocks to show up before reading the account again.
  await context.raw.waitForLevel(await context.raw.level() + 2)
  context.equal(label + ': the counter did not move', await context.raw.counter(account.address), counter)
  context.equal(label + ': the balance did not move', await context.raw.balance(account.address), balance)
  return record
}
