import { describeError, PreconditionNotMet } from '../errors.ts'
import type { CaseContext, ChainCase } from '../harness.ts'
import { summarizeReceipt } from '../raw-rpc.ts'
import { sendApplied } from './shared.ts'

const limits = { gasLimit: 4000, storageLimit: 300 }
const attempts = 3

// Two sends that must reach the node inside one block interval. Whether they did is read from the
// chain after each attempt. An attempt that missed the interval is repeated, at most three times,
// and none of its results are recorded. When every attempt missed, the case ends with
// PreconditionNotMet: it has not passed, and it has shown nothing about the SDK.
async function insideOneBlockInterval<T>(context: CaseContext, what: string, attempt: () => Promise<{ met: boolean; why: string; value: T }>): Promise<T> {
  const missed: string[] = []
  for (let number = 1; number <= attempts; number++) {
    const result = await attempt()
    if (result.met) {
      context.evidence[what + ': attempts'] = { used: number, missed }
      return result.value
    }
    missed.push('attempt ' + number + ': ' + result.why)
  }
  throw new PreconditionNotMet(what + ' in none of ' + attempts + ' attempts (' + missed.join('; ') + ')')
}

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
      const result = await insideOneBlockInterval(context, 'the second transfer was sent while the first was in no block', async () => {
        const start = await context.raw.waitForFreshHead()
        const counter = await context.raw.counter(owner!.address)
        const before = [await context.raw.balance(first!.address), await context.raw.balance(second!.address)]
        const sent = await tezos.contract.transfer({ to: first!.address, amount: 1 })
        // A second toolkit has no memory of the first operation and reads the same counter from the head.
        const other = await context.toolkit(owner).contract.transfer({ to: second!.address, amount: 1 }).then(
          operation => ({ record: { thrown: false as const }, hash: operation.hash, message: undefined }),
          error => ({ record: describeError(error), hash: undefined, message: error instanceof Error ? error.message.slice(0, 1500) : String(error) }))
        const headAfter = await context.raw.level()
        const found = await context.raw.findOperation(sent.hash, start)
        // Let a second transfer that the node accepted reach a block too, so the next attempt starts clean.
        if (other.hash) await context.raw.findOperation(other.hash, start, 20_000).catch(() => undefined)
        await context.raw.waitForLevel(found.level + 2)
        return {
          met: found.level > headAfter,
          why: 'the first transfer was in block ' + found.level + ', and the head was at ' + headAfter + ' when the second send returned',
          value: { counter, before, found, other }
        }
      })
      const { counter, before, found, other } = result
      context.observation.secondBeforeInclusion = other.record
      if (other.hash) context.evidence.secondHash = other.hash
      if (other.message) context.evidence.secondMessage = other.message
      context.equal('first transfer: the node stores transaction, all applied',
        summarizeReceipt(found.operation).map(content => [content.kind, content.status]), [['transaction', 'applied']])
      context.equal('the first recipient received 1 tez', await context.raw.balance(first!.address) - before[0]!, 1_000_000n)
      context.equal('exactly one operation used a counter', await context.raw.counter(owner!.address), counter + 1n)
      context.equal('the second recipient received nothing', await context.raw.balance(second!.address) - before[1]!, 0n)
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
      const balances = (accounts: readonly { address: string }[]) => Promise.all(accounts.map(account => context.raw.balance(account.address)))
      // Where an operation is once the two blocks after `from` exist, or undefined when it is in none of them.
      const levelOf = async (hash: string, start: number, from: number) => {
        await context.raw.waitForLevel(from + 2)
        for (let level = start; level <= from + 2; level++) if (await context.raw.operationAt(level, hash)) return level
        return undefined
      }

      const first = await insideOneBlockInterval(context, 'the replacement was sent while the first operation was in no block', async () => {
        const counter = await context.raw.counter(owner!.address)
        const before = await balances([replaced!, winner!])
        const start = await context.raw.waitForFreshHead()
        const low = await tezos.contract.transfer({ to: replaced!.address, amount: 1, fee: 1000, ...limits })
        const high = await tezos.contract.transfer({ to: winner!.address, amount: 1, fee: 2000, ...limits }).then(
          operation => ({ operation, error: undefined }), (error: unknown) => ({ operation: undefined, error }))
        const headAfter = await context.raw.level()
        const found = high.operation ? await context.raw.findOperation(high.operation.hash, start, 20_000).catch(() => undefined) : undefined
        const end = found?.level ?? headAfter
        const lowLevel = await levelOf(low.hash, start, end)
        const met = lowLevel === undefined || lowLevel > headAfter
        // With both operations at the node in time, a refused replacement is a result and not a missed interval.
        if (met && high.error) throw high.error
        return {
          met,
          why: 'the first operation was in block ' + lowLevel + ', and the head was at ' + headAfter + ' when the replacement returned' +
            (high.error ? ' with ' + describeError(high.error).class : ''),
          value: { counter, before, start, low, found, lowLevel, end }
        }
      })
      context.check('replacement with double the fee: the node stores transaction, all applied',
        first.found !== undefined && summarizeReceipt(first.found.operation).every(content => content.kind === 'transaction' && content.status === 'applied'),
        first.found ? summarizeReceipt(first.found.operation) : 'the replacement is in no block')
      context.equal('the replaced operation is in no block', first.lowLevel, undefined)
      const after = await balances([replaced!, winner!])
      context.equal('the replaced recipient received nothing', after[0]! - first.before[0]!, 0n)
      context.equal('the winning recipient received 1 tez', after[1]! - first.before[1]!, 1_000_000n)
      context.equal('one counter was used', await context.raw.counter(owner!.address), first.counter + 1n)
      context.equal('the node stores the higher fee', String(first.found?.operation.contents[0]?.fee), '2000')

      const second = await insideOneBlockInterval(context, 'the fee of one mutez more was sent while the pending operation was in no block', async () => {
        const before = await balances([kept!, loser!])
        const start = await context.raw.waitForFreshHead()
        const pending = await tezos.contract.transfer({ to: kept!.address, amount: 1, fee: 3000, ...limits })
        const other = await tezos.contract.transfer({ to: loser!.address, amount: 1, fee: 3001, ...limits }).then(
          operation => ({ record: { thrown: false as const }, hash: operation.hash, message: undefined }),
          error => ({ record: describeError(error), hash: undefined, message: error instanceof Error ? error.message.slice(0, 1500) : String(error) }))
        const headAfter = await context.raw.level()
        const found = await context.raw.findOperation(pending.hash, start, 20_000).catch(() => undefined)
        if (other.hash) await context.raw.findOperation(other.hash, start, 20_000).catch(() => undefined)
        const end = found?.level ?? headAfter
        await context.raw.waitForLevel(end + 2)
        return {
          met: found === undefined || found.level > headAfter,
          why: 'the pending operation was in block ' + found?.level + ', and the head was at ' + headAfter + ' when the second send returned',
          value: { before, found, other }
        }
      })
      context.observation.replacementWithOneMutezMore = second.other.record
      if (second.other.message) context.evidence.rejectedMessage = second.other.message
      context.check('a fee one mutez higher does not replace the pending operation', second.other.record.thrown)
      context.check('the pending operation: the node stores transaction, all applied',
        second.found !== undefined && summarizeReceipt(second.found.operation).every(content => content.kind === 'transaction' && content.status === 'applied'),
        second.found ? summarizeReceipt(second.found.operation) : 'the pending operation is in no block')
      const final = await balances([kept!, loser!])
      context.equal('the kept recipient received 1 tez', final[0]! - second.before[0]!, 1_000_000n)
      context.equal('the losing recipient received nothing', final[1]! - second.before[1]!, 0n)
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
