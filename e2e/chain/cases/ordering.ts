import { describeError } from '../errors.ts'
import type { ChainCase } from '../harness.ts'
import { sendApplied } from './shared.ts'

const limits = { gasLimit: 4000, storageLimit: 300 }

export const orderingCases: ChainCase[] = [
  {
    id: 'counter.same-account-one-block',
    title: 'A second operation from one account before the first is included',
    // Runs alone: both operations must reach the node within one block interval.
    exclusive: true,
    accounts: { owner: { tez: 20 }, first: { tez: 0 }, second: { tez: 0 }, third: { tez: 0 } },
    async run(context) {
      const { owner, first, second, third } = context.accounts as Required<typeof context.accounts>
      const tezos = context.toolkit(owner)
      await sendApplied(context, owner!, 'reveal', [], () => tezos.contract.reveal({}))
      const start = await context.raw.waitForFreshHead()
      const counter = await context.raw.counter(owner!.address)
      const sent = await tezos.contract.transfer({ to: first!.address, amount: 1 })
      // A second toolkit has no memory of the first operation and reads the same counter from the head.
      let record: unknown
      try {
        const other = await context.toolkit(owner).contract.transfer({ to: second!.address, amount: 1 })
        record = { thrown: false }
        context.evidence.secondHash = other.hash
      } catch (error) {
        record = describeError(error)
        context.evidence.secondMessage = error instanceof Error ? error.message.slice(0, 1500) : String(error)
      }
      context.observation.secondBeforeInclusion = record
      const found = await context.applied('first transfer', sent, start, ['transaction'])
      await context.raw.waitForLevel(found.level + 2)
      context.equal('the first recipient holds 1 tez', await context.raw.balance(first!.address), 1_000_000n)
      context.equal('exactly one operation used a counter', await context.raw.counter(owner!.address), counter + 1n)
      context.equal('the second recipient was never allocated', await context.raw.exists(second!.address), false)
      await sendApplied(context, owner!, 'transfer after inclusion', ['transaction'],
        () => tezos.contract.transfer({ to: third!.address, amount: 1 }))
      context.equal('the next operation used the next counter', await context.raw.counter(owner!.address), counter + 2n)
    }
  },
  {
    id: 'counter.two-accounts-one-block',
    title: 'Two accounts send at the same moment',
    accounts: { left: { tez: 10 }, right: { tez: 10 }, recipient: { tez: 0 } },
    async run(context) {
      const { left, right, recipient } = context.accounts as Required<typeof context.accounts>
      const start = await context.raw.waitForFreshHead()
      const [a, b] = await Promise.all([left!, right!].map(account =>
        context.toolkit(account).contract.transfer({ to: recipient!.address, amount: 1 })))
      const foundA = await context.applied('left transfer', a!, start, ['reveal', 'transaction'])
      const foundB = await context.applied('right transfer', b!, start, ['reveal', 'transaction'])
      context.equal('the recipient holds both amounts', await context.raw.balance(recipient!.address), 2_000_000n)
      context.check('the two operations have different hashes', a!.hash !== b!.hash)
      context.evidence.levels = [foundA.level, foundB.level]
      context.observation.bothApplied = true
    }
  },
  {
    id: 'mempool.replacement',
    title: 'Replace a pending operation with a higher fee, and fail to with a fee that is too close',
    // Runs alone: the replacement must reach the node before the next block.
    exclusive: true,
    accounts: { owner: { tez: 20 }, replaced: { tez: 0 }, winner: { tez: 0 }, kept: { tez: 0 }, loser: { tez: 0 } },
    async run(context) {
      const { owner, replaced, winner, kept, loser } = context.accounts as Required<typeof context.accounts>
      const tezos = context.toolkit(owner)
      await sendApplied(context, owner!, 'reveal', [], () => tezos.contract.reveal({}))
      const counter = await context.raw.counter(owner!.address)

      const start = await context.raw.waitForFreshHead()
      const low = await tezos.contract.transfer({ to: replaced!.address, amount: 1, fee: 1000, ...limits })
      const high = await tezos.contract.transfer({ to: winner!.address, amount: 1, fee: 2000, ...limits })
      const found = await context.applied('replacement with double the fee', high, start, ['transaction'])
      await context.raw.waitForLevel(found.level + 2)
      context.equal('the replaced operation is in no block', await context.raw.absentBetween(low.hash, start, found.level + 2), true)
      context.equal('the replaced recipient was never allocated', await context.raw.exists(replaced!.address), false)
      context.equal('the winning recipient holds 1 tez', await context.raw.balance(winner!.address), 1_000_000n)
      context.equal('one counter was used', await context.raw.counter(owner!.address), counter + 1n)
      context.equal('the node stores the higher fee', String(found.operation.contents[0]?.fee), '2000')

      const again = await context.raw.waitForFreshHead()
      const pending = await tezos.contract.transfer({ to: kept!.address, amount: 1, fee: 3000, ...limits })
      let record: unknown
      try {
        await tezos.contract.transfer({ to: loser!.address, amount: 1, fee: 3001, ...limits })
        record = { thrown: false }
      } catch (error) {
        record = describeError(error)
        context.evidence.rejectedMessage = error instanceof Error ? error.message.slice(0, 1500) : String(error)
      }
      context.observation.replacementWithOneMutezMore = record
      context.check('a fee one mutez higher does not replace the pending operation', (record as { thrown: boolean }).thrown)
      await context.applied('the pending operation', pending, again, ['transaction'])
      context.equal('the kept recipient holds 1 tez', await context.raw.balance(kept!.address), 1_000_000n)
      context.equal('the losing recipient was never allocated', await context.raw.exists(loser!.address), false)
    }
  },
  {
    id: 'fee.max-fee-mutez',
    title: 'config.maxFeeMutez below, above and outside the valid range',
    accounts: { owner: { tez: 20 }, recipient: { tez: 5 } },
    async run(context) {
      const owner = context.accounts.owner!
      const recipient = context.accounts.recipient!
      const plain = context.toolkit(owner)
      await sendApplied(context, owner, 'reveal', [], () => plain.contract.reveal({}))
      const estimate = await plain.estimate.transfer({ to: recipient.address, amount: 1 })
      context.evidence.suggestedFeeMutez = estimate.suggestedFeeMutez
      const observed: Record<string, unknown> = {}
      const limitsToTry: [string, unknown][] = [
        ['oneMutezBelowTheFee', estimate.suggestedFeeMutez - 1], ['equalToTheFee', estimate.suggestedFeeMutez],
        ['notANumber', Number.NaN], ['negative', -1], ['fraction', 1000.5]
      ]
      for (const [label, maxFeeMutez] of limitsToTry) {
        const tezos = context.toolkit(owner)
        // Lanes without the option ignore the unknown config key.
        tezos.setProvider({ config: { maxFeeMutez } as object })
        const counter = await context.raw.counter(owner.address)
        const start = await context.raw.level()
        try {
          const operation = await tezos.contract.transfer({ to: recipient.address, amount: 1 })
          await context.applied(label + ': sent', operation, start, ['transaction'])
          observed[label] = { thrown: false, applied: true }
        } catch (error) {
          observed[label] = describeError(error)
          await context.raw.waitForLevel(await context.raw.level() + 2)
          context.equal(label + ': refused without using a counter', await context.raw.counter(owner.address), counter)
        }
      }
      // The wallet API with the default wallet provider signs with the same signer and goes through the same check.
      {
        const tezos = context.toolkit(owner)
        tezos.setProvider({ config: { maxFeeMutez: estimate.suggestedFeeMutez - 1 } as object })
        const counter = await context.raw.counter(owner.address)
        const start = await context.raw.level()
        try {
          const operation = await tezos.wallet.transfer({ to: recipient.address, amount: 1 }).send()
          await context.applied('wallet API below the fee: sent', { hash: operation.opHash, confirmation: count => operation.confirmation(count) }, start, ['transaction'])
          observed.walletApiOneMutezBelowTheFee = { thrown: false, applied: true }
        } catch (error) {
          observed.walletApiOneMutezBelowTheFee = describeError(error)
          await context.raw.waitForLevel(await context.raw.level() + 2)
          context.equal('wallet API below the fee: refused without using a counter', await context.raw.counter(owner.address), counter)
        }
      }
      context.observation.maxFeeMutez = observed
      context.check('a limit equal to the fee lets the operation through',
        (observed.equalToTheFee as { thrown: boolean }).thrown === false, observed.equalToTheFee)
    }
  }
]
