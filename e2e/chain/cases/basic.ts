import { contracts } from '../contracts.ts'
import { describeError } from '../errors.ts'
import { bootstrap, type ChainCase } from '../harness.ts'
import { allocationBurnMutez, costs, originateSink, resultOf, scriptSections, sendApplied, sinkInit, sinkState } from './shared.ts'

export const basicCases: ChainCase[] = [
  {
    id: 'transfer.implicit',
    title: 'Transfer from a new account to an unallocated address, with the reveal Taquito adds',
    accounts: { sender: { tez: 20 }, recipient: { tez: 0 } },
    async run(context) {
      const { sender, recipient } = context.accounts as Required<typeof context.accounts>
      const tezos = context.toolkit(sender)
      const before = await context.raw.balance(sender!.address)
      const { operation, found } = await sendApplied(context, sender!, 'transfer', ['transaction'],
        () => tezos.contract.transfer({ to: recipient!.address, amount: 3 }))
      const fees = found.operation.contents.reduce((sum, content) => sum + BigInt(String(content.fee)), 0n)
      context.equal('the recipient holds 3 tez', await context.raw.balance(recipient!.address), 3_000_000n)
      context.equal('the sender paid the amount, the fees and one allocation burn',
        before - await context.raw.balance(sender!.address), 3_000_000n + fees + allocationBurnMutez)
      context.equal('the node has the sender public key', await context.raw.managerKey(sender!.address), sender!.publicKey)
      context.equal('Taquito reports the inclusion level', operation.includedInBlock, found.level)
      context.equal('Taquito reports the status the node stores', operation.status, 'applied')
      context.equal('Taquito reports the fee the node stores', String(operation.fee), String(found.operation.contents.at(-1)?.fee))
      context.observation.costs = costs(found)
      context.evidence.hash = operation.hash
      context.evidence.level = found.level
    }
  },
  {
    id: 'reveal.explicit',
    title: 'Explicit reveal, then a second reveal of the same key',
    accounts: { owner: { tez: 5 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      context.equal('the key is unrevealed at the start', await context.raw.managerKey(owner.address), null)
      const start = await context.raw.level()
      const operation = await tezos.contract.reveal({})
      const found = await context.applied('reveal', operation, start, ['reveal'])
      context.equal('the node has the public key', await context.raw.managerKey(owner.address), owner.publicKey)
      context.observation.costs = costs(found)
      let second: unknown
      try { await tezos.contract.reveal({}); second = { thrown: false } } catch (error) { second = describeError(error) }
      context.observation.secondReveal = second
      context.check('a second reveal is refused', (second as { thrown: boolean }).thrown)
    }
  },
  {
    id: 'origination.contract',
    title: 'Originate a contract and read its script and storage from the node',
    accounts: { owner: { tez: 30 } },
    async run(context) {
      const owner = context.accounts.owner!
      const { address, found } = await originateSink(context, owner, context.toolkit(owner))
      const script = await context.raw.script(address) as { code: unknown; storage: unknown }
      context.equal('the node stores the originated code', scriptSections(script.code), scriptSections(contracts.sink.code))
      context.equal('the node stores the initial storage', script.storage, sinkInit)
      context.observation.costs = costs(found)
      context.evidence.contract = address
    }
  },
  {
    id: 'call.entrypoint',
    title: 'Call a named entrypoint twice and read the storage',
    accounts: { owner: { tez: 30 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      const first = await sendApplied(context, owner, 'increment 5', ['transaction'], () => contract.methodsObject.increment!(5).send())
      // The second call carries tez. The receipt and the balance of the contract say what arrived.
      const paid = await sendApplied(context, owner, 'increment 7 with 2 tez', ['transaction'], () => contract.methodsObject.increment!(7).send({ amount: 2 }))
      context.equal('the node stores the 2 tez of the call in the operation', String(paid.found.operation.contents.at(-1)?.amount), '2000000')
      context.equal('the contract holds the 2 tez sent with the call', await context.raw.balance(address), 2_000_000n)
      context.equal('the node stores counter 12', (await sinkState(context, address)).counter, '12')
      const decoded = await contract.storage<{ counter: { toString(): string } }>()
      context.equal('Taquito decodes the same counter', decoded.counter.toString(), '12')
      context.equal('Taquito lists the entrypoints of the script', Object.keys(contract.entrypoints.entrypoints).sort(), [
        'abcdefghijklmnopqrstuvwxyz01234', 'constructor', 'emit', 'fail_nat', 'fail_pair', 'fail_string', 'increment',
        'run', 'store_bytes', 'store_string', 'toString'
      ])
      context.observation.costs = costs(first.found)
    }
  },
  {
    id: 'view.onchain',
    title: 'Run on-chain views and compare them with the node',
    accounts: { owner: { tez: 30 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      await sendApplied(context, owner, 'increment 12', ['transaction'], () => contract.methodsObject.increment!(12).send())
      const counter = await contract.contractViews.get_counter!().executeView({ viewCaller: owner.address })
      const sum = await contract.contractViews.add!(30).executeView({ viewCaller: owner.address })
      context.equal('get_counter matches the node', { int: String(counter) }, await context.raw.runScriptView(address, 'get_counter', { prim: 'Unit' }))
      context.equal('add matches the node', { int: String(sum) }, await context.raw.runScriptView(address, 'add', { int: '30' }))
      context.observation.views = { getCounter: String(counter), add: String(sum) }
    }
  },
  {
    id: 'batch.mixed',
    title: 'One batch with a transfer, a contract call and an origination',
    accounts: { owner: { tez: 40 }, recipient: { tez: 0 } },
    async run(context) {
      const owner = context.accounts.owner!
      const recipient = context.accounts.recipient!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      const { operation, found } = await sendApplied(context, owner, 'batch', ['transaction', 'transaction', 'origination'], () =>
        tezos.contract.batch()
          .withTransfer({ to: recipient.address, amount: 2 })
          .withContractCall(contract.methodsObject.increment!(4))
          .withOrigination({ code: contracts.sink.code, init: sinkInit })
          .send())
      context.equal('the recipient holds 2 tez', await context.raw.balance(recipient.address), 2_000_000n)
      context.equal('the call inside the batch changed the storage', (await sinkState(context, address)).counter, '4')
      const second = resultOf(found.operation.contents.at(-1)).originated_contracts?.[0] ?? ''
      context.check('the batch originated a second contract', await context.raw.exists(second), second)
      context.equal('the three contents share one operation hash', found.operation.hash, operation.hash)
      context.observation.costs = costs(found)
      // A contract call in a batch with its own amount, fee and limits. The values are odd on purpose,
      // so that no estimate gives them, and the node's receipt says whether they were used.
      const options = { amount: 1, fee: 1789, gasLimit: 5432, storageLimit: 21 }
      const withOptions = await sendApplied(context, owner, 'batch with call options', ['transaction', 'transaction'], () =>
        tezos.contract.batch()
          .withContractCall(contract.methodsObject.increment!(6), options)
          .withTransfer({ to: recipient.address, amount: 1 })
          .send())
      const call = withOptions.found.operation.contents.find(content => content.destination === address)
      context.equal('the node stores the amount, fee and limits given to the call in the batch',
        { amount: String(call?.amount), fee: String(call?.fee), gasLimit: String(call?.gas_limit), storageLimit: String(call?.storage_limit) },
        { amount: '1000000', fee: '1789', gasLimit: '5432', storageLimit: '21' })
      context.equal('the contract holds the 1 tez sent with the call in the batch', await context.raw.balance(address), 1_000_000n)
      context.equal('the second call inside a batch changed the storage', (await sinkState(context, address)).counter, '10')
    }
  },
  {
    id: 'delegation.set-unset',
    title: 'Delegate to a baker, then withdraw the delegation',
    accounts: { owner: { tez: 10 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const set = await sendApplied(context, owner, 'set delegate', ['delegation'],
        () => tezos.contract.setDelegate({ source: owner.address, delegate: bootstrap.baker1 }))
      context.equal('the node has the baker as delegate', await context.raw.delegate(owner.address), bootstrap.baker1)
      await sendApplied(context, owner, 'withdraw delegate', ['delegation'],
        () => tezos.contract.setDelegate({ source: owner.address }))
      context.equal('the node has no delegate', await context.raw.delegate(owner.address), null)
      context.observation.costs = costs(set.found)
    }
  }
]
