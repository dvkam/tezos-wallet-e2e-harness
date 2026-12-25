import { setTimeout as sleep } from 'node:timers/promises'
import blake from 'blakejs'
import { contracts } from '../contracts.ts'
import { describeError } from '../errors.ts'
import type { FaultProxy } from '../fault-proxy.ts'
import type { Account, CaseContext, ChainCase } from '../harness.ts'
import { base58Encode } from '../keys.ts'
import { expectRejected, originateSink, resultOf, scriptForm, scriptSections, sendApplied, sinkState } from './shared.ts'

// Big map key hash computed from the node's own packing, without Taquito.
async function exprHash(context: CaseContext, data: unknown, type: unknown) {
  const packed = await context.raw.packData(data, type)
  return base58Encode('expr', blake.blake2b(Buffer.from(packed, 'hex'), undefined, 32))
}

// Sends one call and records whether it was applied or rejected, with the chain as witness.
async function attempt(context: CaseContext, account: Account, label: string, send: () => Promise<{ hash: string; confirmation(n?: number): Promise<unknown> }>) {
  const counter = await context.raw.counter(account.address)
  const start = await context.raw.level()
  try {
    const operation = await send()
    await context.applied(label, operation, start, ['transaction'])
    return { thrown: false, applied: true }
  } catch (error) {
    context.evidence[label + ' message'] = error instanceof Error ? error.message.slice(0, 600) : String(error)
    await context.raw.waitForLevel(await context.raw.level() + 2)
    context.equal(label + ': rejected without using a counter', await context.raw.counter(account.address), counter)
    return describeError(error)
  }
}

export const dataCases: ChainCase[] = [
  {
    id: 'bigmap.read-write',
    title: 'Write two big maps and read keys through Taquito and through the node',
    accounts: { owner: { tez: 40 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { found } = await sendApplied(context, owner, 'ledger origination', ['origination'],
        () => tezos.contract.originate({ code: contracts.ledger.code, init: { prim: 'Pair', args: [[], []] } }))
      const address = resultOf(found.operation.contents.at(-1)).originated_contracts?.[0] ?? ''
      const contract = await tezos.contract.at(address)
      const pairKey = { prim: 'Pair', args: [{ string: owner.address }, { int: '7' }] }
      await sendApplied(context, owner, 'four writes in one batch', ['transaction', 'transaction', 'transaction', 'transaction'], () =>
        tezos.contract.batch()
          .withContractCall(contract.methodsObject.set_name!({ 0: 'alice', 1: 5 }))
          .withContractCall(contract.methodsObject.set_name!({ 0: 'bob', 1: 123456789012 }))
          .withContractCall(contract.methodsObject.set_name!({ 0: '', 1: 0 }))
          .withTransfer({ to: address, amount: 0, parameter: { entrypoint: 'set_pair', value: { prim: 'Pair', args: [pairKey, { bytes: 'cafe' }] } } })
          .send())
      const ids = await context.raw.storage(address) as { args: [{ int: string }, { int: string }] }
      const [byName, byPair] = [ids.args[0].int, ids.args[1].int]
      const rawName = async (key: string) => context.raw.bigMapValue(byName, await exprHash(context, { string: key }, { prim: 'string' }))
      context.equal('node: alice is 5', await rawName('alice'), { int: '5' })
      context.equal('node: bob is 123456789012', await rawName('bob'), { int: '123456789012' })
      context.equal('node: the empty key is 0', await rawName(''), { int: '0' })
      context.equal('node: nobody is missing', await rawName('nobody'), undefined)
      const pairType = { prim: 'pair', args: [{ prim: 'address' }, { prim: 'nat' }] }
      context.equal('node: the pair key holds cafe', await context.raw.bigMapValue(byPair, await exprHash(context, pairKey, pairType)), { bytes: 'cafe' })

      // Reads go through a proxy so the requests Taquito makes for a key lookup are visible.
      const proxy = await context.proxy()
      const reader = await context.toolkit(owner, proxy.origin).contract.at(address)
      type BigMap = { get(key: unknown): Promise<unknown>; getMultipleValues(keys: unknown[]): Promise<{ get(key: unknown): unknown }> }
      const storage = await reader.storage<{ by_name: BigMap; by_pair: BigMap }>()
      const before = proxy.log.length
      const alice = await storage.by_name.get('alice')
      const lookup = proxy.log.slice(before).map(entry => entry.method + ' ' + entry.shape)
      const many = await storage.by_name.getMultipleValues(['alice', 'bob', '', 'nobody'])
      const pairValue = await storage.by_pair.get({ 0: owner.address, 1: 7 })
      const read = {
        alice: String(alice), bob: String(many.get('bob')), empty: String(many.get('')),
        nobody: String(await storage.by_name.get('nobody')), manyNobody: String(many.get('nobody')), pair: String(pairValue)
      }
      context.equal('Taquito reads the values the node stores', read,
        { alice: '5', bob: '123456789012', empty: '0', nobody: 'undefined', manyNobody: 'undefined', pair: 'cafe' })
      context.observation.read = read
      context.observation.singleKeyLookupRequests = lookup
      context.observation.packDataRequests = proxy.count(entry => entry.path.endsWith('/helpers/scripts/pack_data'))
    }
  },
  {
    id: 'ticket.mint-transfer',
    title: 'Mint a ticket to an implicit account and send part of it back with transfer_ticket',
    accounts: { owner: { tez: 40 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { found } = await sendApplied(context, owner, 'ticket contract origination', ['origination'],
        () => tezos.contract.originate({ code: contracts.tickets.code, init: { prim: 'None' } }))
      const address = resultOf(found.operation.contents.at(-1)).originated_contracts?.[0] ?? ''
      const contract = await tezos.contract.at(address)
      const ticket = { ticketer: address, content_type: { prim: 'string' }, content: { string: 'sdk' } }
      const balance = (holder: string) => context.raw.post('/chains/main/blocks/head/context/contracts/' + holder + '/ticket_balance', ticket)
      const minted = await sendApplied(context, owner, 'mint 5', ['transaction'], () => contract.methodsObject.mint!(5).send())
      context.equal('the mint ran one applied internal transfer to the owner',
        minted.found.summary.at(-1)?.internal, [{ kind: 'transaction', status: 'applied' }])
      context.equal('node: the owner holds 5 tickets', await balance(owner.address), '5')
      const sent = await sendApplied(context, owner, 'transfer_ticket 2', ['transfer_ticket'], () => tezos.contract.transferTicket({
        ticketContents: { string: 'sdk' }, ticketTy: { prim: 'string' }, ticketTicketer: address,
        ticketAmount: 2, destination: address, entrypoint: 'receive'
      }))
      context.equal('node: the owner holds 3 tickets', await balance(owner.address), '3')
      context.equal('node: the contract holds 2 tickets', await balance(address), '2')
      const viaSdk = await tezos.rpc.getTicketBalance(owner.address, ticket)
      context.equal('Taquito reads the same ticket balance', String(viaSdk), '3')
      context.observation.transferTicket = sent.found.summary
      // The stored ticket names its ticketer. The node spells that address as bytes in the stored form
      // and as a string in the readable form.
      const holder = await context.toolkit(owner).contract.at(address)
      const form = await scriptForm(context, address, holder.script)
      context.check('the abstraction carries a storage form the node serves', form.storage.length > 0, form)
      // BigNumber and nested values become plain text, so the decoded shape is compared as a whole.
      const text = (value: unknown) => JSON.stringify(value, (_key, item) =>
        item && typeof item === 'object' && typeof (item as { toFixed?: unknown }).toFixed === 'function' ? (item as { toFixed(): string }).toFixed() : item)
      const decoded = text(await holder.storage())
      context.check('Taquito decodes the stored ticket with its ticketer, content and amount',
        decoded.includes(address) && decoded.includes('"sdk"') && decoded.includes('"2"'), decoded)
      // An abstraction pinned to a block decodes its storage from script.storage, so that form has to decode too.
      const fromScript = text(holder.schema.Execute(holder.script.storage))
      context.observation.scriptForm = form
      context.observation.decodedStorage = decoded.split(address).join('<contract>')
      context.observation.scriptStorageDecodesTheSame = fromScript === decoded
      context.evidence.decodedFromScriptStorage = fromScript
      context.observation.overdraw = await expectRejected(context, owner, 'transfer_ticket of more than the balance', () =>
        tezos.contract.transferTicket({
          ticketContents: { string: 'sdk' }, ticketTy: { prim: 'string' }, ticketTicketer: address,
          ticketAmount: 9, destination: address, entrypoint: 'receive'
        }))
    }
  },
  {
    id: 'entrypoint.names',
    title: 'Entrypoints named toString and constructor, and one of 31 characters',
    accounts: { owner: { tez: 40 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      const observed: Record<string, unknown> = {}
      let applied = 0
      for (const name of ['increment', 'abcdefghijklmnopqrstuvwxyz01234', 'toString', 'constructor']) {
        const parameter = await attempt(context, owner, name + ' as a transfer parameter',
          () => tezos.contract.transfer({ to: address, amount: 0, parameter: { entrypoint: name, value: { int: '1' } } }))
        const method = (contract.methodsObject as Record<string, unknown>)[name]
        const viaMethod = typeof method !== 'function' || !Object.hasOwn(contract.methodsObject, name)
          ? { thrown: false, applied: false, missing: true }
          : await attempt(context, owner, name + ' through methodsObject', () => (method as (value: number) => { send(): Promise<{ hash: string; confirmation(): Promise<unknown> }> })(1).send())
        for (const result of [parameter, viaMethod]) if ('applied' in result && result.applied) applied++
        observed[name] = { parameter, methodsObject: viaMethod }
      }
      context.equal('the counter equals the number of applied calls', (await sinkState(context, address)).counter, String(applied))
      for (const name of ['increment', 'abcdefghijklmnopqrstuvwxyz01234']) {
        context.equal(name + ' is applied through both paths', observed[name],
          { parameter: { thrown: false, applied: true }, methodsObject: { thrown: false, applied: true } })
      }
      context.observation.entrypoints = observed
    }
  },
  {
    id: 'strings.unicode-and-large',
    title: 'Unicode as bytes, Unicode in a Michelson string, escapes, and strings near the operation size limit',
    accounts: { owner: { tez: 80 } },
    timeoutMs: 300_000,
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      const unicode = 'héllo wörld ☃ 𝄞 日本語'
      const hex = context.sdk.utils.stringToBytes(unicode)
      context.equal('stringToBytes is UTF-8', hex, Buffer.from(unicode, 'utf8').toString('hex'))
      await sendApplied(context, owner, 'store Unicode as bytes', ['transaction'], () => contract.methodsObject.store_bytes!(hex).send())
      const stored = (await sinkState(context, address)).blob
      context.equal('the node stores the UTF-8 bytes', stored, Buffer.from(unicode, 'utf8').toString('hex'))
      context.equal('bytesToString restores the text', context.sdk.utils.bytesToString(stored), unicode)

      context.observation.unicodeInString = await expectRejected(context, owner, 'Unicode in a Michelson string',
        () => contract.methodsObject.store_string!(unicode).send())
      const escaped = 'quote " backslash \\ newline \n end'
      await sendApplied(context, owner, 'store a string with escapes', ['transaction'], () => contract.methodsObject.store_string!(escaped).send())
      context.equal('the node stores the escaped string', (await sinkState(context, address)).text, escaped)
      const decoded = await contract.storage<{ text: string }>()
      context.equal('Taquito decodes the escaped string', decoded.text, escaped)

      const large = 'a'.repeat(20_000)
      await sendApplied(context, owner, 'store 20,000 characters', ['transaction'], () => contract.methodsObject.store_string!(large).send())
      context.equal('the node stores 20,000 characters', (await sinkState(context, address)).text.length, 20_000)
      context.observation.aboveOperationSize = await expectRejected(context, owner, 'a 33,000 character string',
        () => contract.methodsObject.store_string!('a'.repeat(33_000)).send())
    }
  },
  {
    id: 'batch.large',
    title: 'A batch of 150 transfers, and a batch of calls too large for one operation',
    accounts: { owner: { tez: 40 }, recipient: { tez: 1 } },
    timeoutMs: 300_000,
    async run(context) {
      const owner = context.accounts.owner!
      const recipient = context.accounts.recipient!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      const transfers = tezos.contract.batch()
      for (let index = 0; index < 150; index++) transfers.withTransfer({ to: recipient.address, amount: 1, mutez: true })
      const before = await context.raw.balance(recipient.address)
      const { found } = await sendApplied(context, owner, '150 transfers', Array.from({ length: 150 }, () => 'transaction'), () => transfers.send())
      context.equal('the recipient received 150 mutez', await context.raw.balance(recipient.address) - before, 150n)
      const counters = found.operation.contents.map(content => BigInt(String(content.counter)))
      context.check('the counters rise by one', counters.every((counter, index) => index === 0 || counter === counters[index - 1]! + 1n))
      // 70 calls with 500 bytes each forge to about 39,000 bytes. The protocol allows 32,768 per operation.
      const calls = tezos.contract.batch()
      for (let index = 0; index < 70; index++) calls.withContractCall(contract.methodsObject.store_bytes!('ab'.repeat(500)))
      context.observation.tooLarge = await expectRejected(context, owner, '70 calls of 500 bytes', () => calls.send())
    }
  },
  {
    id: 'micheline.depth-onchain',
    title: 'A lambda nested 1001 and 1002 sequences deep, with and without a fee limit',
    accounts: { owner: { tez: 40 } },
    async run(context) {
      const owner = context.accounts.owner!
      const plain = context.toolkit(owner)
      const { address } = await originateSink(context, owner, plain)
      const limited = context.toolkit(owner)
      limited.setProvider({ config: { maxFeeMutez: 1_000_000 } as object })
      // `sequences` nested arrays put the innermost node `sequences - 1` levels below the root.
      const nest = (sequences: number) => {
        let value: unknown[] = []
        for (let index = 1; index < sequences; index++) value = [value]
        return value
      }
      const observed: Record<string, unknown> = {}
      for (const [label, tezos] of [['noFeeLimit', plain], ['withFeeLimit', limited]] as const) {
        for (const sequences of [1001, 1002]) {
          observed[label + sequences] = await attempt(context, owner, label + ' ' + sequences + ' sequences', () =>
            tezos.contract.transfer({ to: address, amount: 0, parameter: { entrypoint: 'run', value: nest(sequences) as never } }))
        }
      }
      context.equal('without a fee limit both depths are applied', [observed.noFeeLimit1001, observed.noFeeLimit1002],
        [{ thrown: false, applied: true }, { thrown: false, applied: true }])
      context.equal('1001 sequences are applied with a fee limit', observed.withFeeLimit1001, { thrown: false, applied: true })
      context.observation.depth = observed
    }
  },
  {
    id: 'events.emit',
    title: 'A contract event in the receipt and through the event subscription',
    accounts: { owner: { tez: 40 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      tezos.setStreamProvider(tezos.getFactory(context.sdk.taquito.PollingSubscribeProvider)({ pollingIntervalMilliseconds: 500 }))
      const received: { opHash: string; level: number; tag?: string; payload?: unknown; type?: unknown; source?: string }[] = []
      const subscription = tezos.stream.subscribeEvent({ tag: 'note', address })
      subscription.on('data', event => received.push(event as never))
      const { operation, found } = await sendApplied(context, owner, 'emit', ['transaction'],
        () => contract.methodsObject.emit!('hello events').send())
      const [internal] = found.operation.contents.at(-1)?.metadata?.internal_operation_results ?? []
      context.equal('node: the receipt holds one applied event',
        found.summary.at(-1)?.internal, [{ kind: 'event', status: 'applied', tag: 'note' }])
      context.equal('node: the event carries the string', [internal?.payload, internal?.type], [{ string: 'hello events' }, { prim: 'string' }])
      const deadline = Date.now() + 30_000
      while (!received.length && Date.now() < deadline) await sleep(250)
      subscription.close()
      const [event] = received
      context.equal('the subscription delivered the event once', received.length, 1)
      context.equal('the delivered event matches the receipt',
        [event?.opHash, event?.level, event?.tag, event?.payload, event?.type, event?.source],
        [operation.hash, found.level, 'note', { string: 'hello events' }, { prim: 'string' }, address])
      context.observation.eventSchemaTags = contract.eventSchema.map(schema => schema.tag)
      context.observation.delivered = received.length
    }
  },
  {
    id: 'contract.cache',
    title: 'contract.at() twice: fresh storage, untouched code, and the requests each call makes',
    accounts: { owner: { tez: 40 } },
    async run(context) {
      const owner = context.accounts.owner!
      const writer = context.toolkit(owner)
      const { address } = await originateSink(context, owner, writer)
      const proxy = await context.proxy()
      const tezos = context.toolkit(owner, proxy.origin)
      const shapesOf = (source: FaultProxy, from: number) => source.log.slice(from).map(entry => entry.method + ' ' + entry.shape).sort()
      const shapes = (from: number) => shapesOf(proxy, from)
      const first = await tezos.contract.at(address)
      const firstRequests = shapes(0)
      const firstForm = await scriptForm(context, address, first.script)
      context.check('the first abstraction carries a storage form the node serves', firstForm.storage.length > 0, firstForm)
      context.check('the first abstraction carries a code form the node serves', firstForm.code.length > 0, firstForm)
      await sendApplied(context, owner, 'increment 5', ['transaction'],
        async () => (await writer.contract.at(address)).methodsObject.increment!(5).send())
      const mark = proxy.log.length
      const second = await tezos.contract.at(address)
      const secondRequests = shapes(mark)
      const secondForm = await scriptForm(context, address, second.script)
      context.check('the second abstraction carries a storage form the node serves now', secondForm.storage.length > 0, secondForm)
      const decoded = await second.storage<{ counter: { toString(): string } }>()
      context.equal('the second abstraction decodes the new counter', decoded.counter.toString(), '5')
      context.equal('the first abstraction still decodes fresh storage on request',
        (await first.storage<{ counter: { toString(): string } }>()).counter.toString(), '5')
      // A caller that edits the script it was given must not change what the next caller gets.
      ;(second.script.code as unknown[]).length = 0
      for (const key of Object.keys(second.entrypoints.entrypoints)) delete second.entrypoints.entrypoints[key]
      const third = await tezos.contract.at(address)
      context.equal('a third abstraction has the code the node stores', scriptSections(third.script.code), scriptSections(contracts.sink.code))
      context.equal('a third abstraction has all entrypoints', Object.keys(third.entrypoints.entrypoints).length, 11)
      await sendApplied(context, owner, 'increment through the third abstraction', ['transaction'], () => third.methodsObject.increment!(2).send())
      context.equal('node: the counter is 7', (await sinkState(context, address)).counter, '7')
      context.observation.firstAtScriptForm = firstForm
      context.observation.secondAtScriptForm = secondForm
      context.observation.firstAtRequests = firstRequests
      context.observation.secondAtRequests = secondRequests
      const clear = (tezos as unknown as { clearContractCache?: () => void }).clearContractCache
      context.observation.hasClearContractCache = typeof clear === 'function'
      let afterClear: string[] | null = null
      if (typeof clear === 'function') {
        clear.call(tezos)
        const cleared = proxy.log.length
        await tezos.contract.at(address)
        afterClear = shapes(cleared)
      }
      context.observation.atRequestsAfterClear = afterClear
      // Lanes without the option ignore the unknown config key.
      const plainProxy = await context.proxy()
      const uncached = context.toolkit(owner, plainProxy.origin)
      uncached.setProvider({ config: { cacheContractDefinitions: false } as object })
      await uncached.contract.at(address)
      const again = plainProxy.log.length
      const fresh = await uncached.contract.at(address)
      const freshForm = await scriptForm(context, address, fresh.script)
      context.check('with the cache switched off the abstraction carries a storage form the node serves now', freshForm.storage.length > 0, freshForm)
      context.observation.cacheOffScriptForm = freshForm
      context.observation.secondAtRequestsWithCacheOff = shapesOf(plainProxy, again)
    }
  },
  {
    id: 'rpc.wire-paths',
    title: 'The RPC requests behind one transfer and its confirmation',
    accounts: { owner: { tez: 10 }, recipient: { tez: 1 } },
    async run(context) {
      const owner = context.accounts.owner!
      await sendApplied(context, owner, 'reveal', [], () => context.toolkit(owner).contract.reveal({}))
      const proxy = await context.proxy()
      const tezos = context.toolkit(owner, proxy.origin)
      const start = await context.raw.level()
      const operation = await tezos.contract.transfer({ to: context.accounts.recipient!.address, amount: 1 })
      const injected = proxy.log.length
      await context.applied('transfer through the proxy', operation, start, ['transaction'])
      const tally: Record<string, number> = {}
      for (const entry of proxy.log.slice(0, injected)) {
        const key = entry.method + ' ' + entry.shape
        tally[key] = (tally[key] ?? 0) + 1
      }
      context.equal('every request before injection was answered 200',
        proxy.log.slice(0, injected).filter(entry => entry.status !== 200).map(entry => entry.path + ' ' + entry.status + ' ' + entry.outcome), [])
      context.observation.untilInjection = Object.fromEntries(Object.entries(tally).sort())
      context.observation.duringConfirmation = [...new Set(proxy.log.slice(injected).map(entry => entry.method + ' ' + entry.shape))].sort()
    }
  }
]
