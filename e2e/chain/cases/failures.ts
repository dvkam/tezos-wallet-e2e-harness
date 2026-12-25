import { contracts } from '../contracts.ts'
import type { ChainCase } from '../harness.ts'
import { expectRejected, originateSink, sendApplied, simulateCall, sinkInit } from './shared.ts'

const explicit = { fee: 5000, gasLimit: 4000, storageLimit: 300 }

export const failureCases: ChainCase[] = [
  {
    id: 'batch.failing-item',
    title: 'A batch whose middle item fails is rejected as a whole',
    accounts: { owner: { tez: 40 }, first: { tez: 0 }, last: { tez: 0 } },
    async run(context) {
      const { owner, first, last } = context.accounts as Required<typeof context.accounts>
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner!, tezos)
      const contract = await tezos.contract.at(address)
      const build = (limits: object) => tezos.contract.batch()
        .withTransfer({ to: first!.address, amount: 1, ...limits })
        .withContractCall(contract.methodsObject.fail_string!(), limits)
        .withTransfer({ to: last!.address, amount: 1, ...limits })
      context.observation.estimated = await expectRejected(context, owner!, 'estimated batch', () => build({}).send())
      context.observation.explicitLimits = await expectRejected(context, owner!, 'batch with explicit limits', () => build(explicit).send())
      context.equal('the first recipient was never allocated', await context.raw.exists(first!.address), false)
      context.equal('the last recipient was never allocated', await context.raw.exists(last!.address), false)
    }
  },
  {
    id: 'limits.too-low',
    title: 'Gas, storage and fee limits below what the operation needs',
    accounts: { owner: { tez: 40 }, recipient: { tez: 0 } },
    async run(context) {
      const owner = context.accounts.owner!
      const recipient = context.accounts.recipient!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      context.observation.gasTransfer = await expectRejected(context, owner, 'transfer with gas limit 10',
        () => tezos.contract.transfer({ to: recipient.address, amount: 1, fee: 5000, gasLimit: 10, storageLimit: 300 }))
      context.observation.gasCall = await expectRejected(context, owner, 'call with gas limit 300',
        () => contract.methodsObject.increment!(1).send({ fee: 5000, gasLimit: 300, storageLimit: 0 }))
      // The node accepts the injection and then never includes the operation, so there is no error to pass on.
      context.observation.fee = await expectRejected(context, owner, 'transfer with fee 1',
        () => tezos.contract.transfer({ to: recipient.address, amount: 1, fee: 1, gasLimit: 4000, storageLimit: 300 }), { mustThrow: false })
      context.observation.storageTransfer = await expectRejected(context, owner, 'allocating transfer with storage limit 0',
        () => tezos.contract.transfer({ to: recipient.address, amount: 1, fee: 5000, gasLimit: 4000, storageLimit: 0 }))
      context.observation.storageOrigination = await expectRejected(context, owner, 'origination with storage limit 10',
        () => tezos.contract.originate({ code: contracts.sink.code, init: sinkInit, fee: 20000, gasLimit: 10000, storageLimit: 10 }))
      context.equal('the recipient was never allocated', await context.raw.exists(recipient.address), false)
    }
  },
  {
    id: 'balance.insufficient',
    title: 'Transfers of more than the balance, with and without estimation',
    accounts: { owner: { tez: 2 }, recipient: { tez: 0 } },
    async run(context) {
      const owner = context.accounts.owner!
      const recipient = context.accounts.recipient!
      const tezos = context.toolkit(owner)
      context.observation.estimated = await expectRejected(context, owner, 'transfer of 50 tez',
        () => tezos.contract.transfer({ to: recipient.address, amount: 50 }))
      context.observation.explicitLimits = await expectRejected(context, owner, 'transfer of 50 tez with explicit limits',
        () => tezos.contract.transfer({ to: recipient.address, amount: 50, ...explicit }))
      context.observation.wholeBalance = await expectRejected(context, owner, 'transfer of the whole balance',
        () => tezos.contract.transfer({ to: recipient.address, amount: 2 }))
      context.observation.estimateOnly = await expectRejected(context, owner, 'estimate of 50 tez',
        () => tezos.estimate.transfer({ to: recipient.address, amount: 50 }))
      context.equal('the recipient was never allocated', await context.raw.exists(recipient.address), false)
    }
  },
  {
    id: 'failwith.payloads',
    title: 'FAILWITH with a string, a nat and a pair',
    accounts: { owner: { tez: 40 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const { address } = await originateSink(context, owner, tezos)
      const contract = await tezos.contract.at(address)
      const calls: [string, unknown, () => Promise<unknown>][] = [
        ['fail_string', { prim: 'Unit' }, () => contract.methodsObject.fail_string!().send()],
        ['fail_nat', { int: '77' }, () => contract.methodsObject.fail_nat!(77).send()],
        ['fail_pair', { prim: 'Unit' }, () => contract.methodsObject.fail_pair!().send()]
      ]
      const observed: Record<string, unknown> = {}
      for (const [entrypoint, value, send] of calls) {
        const simulated = await simulateCall(context, owner, address, entrypoint, value)
        const expectedWith = simulated.errors?.find(error => error.with !== undefined)?.with
        context.check(entrypoint + ': the node rejects the script with a value', expectedWith !== undefined, simulated)
        let payload: unknown
        const record = await expectRejected(context, owner, entrypoint, async () => {
          try { return await send() }
          catch (error) {
            const errors = (error as { errors?: { with?: unknown }[] }).errors
            payload = errors?.find(item => item.with !== undefined)?.with
            throw error
          }
        })
        context.equal(entrypoint + ': Taquito carries the value the node returned', payload, expectedWith)
        observed[entrypoint] = { error: record, with: payload ?? null }
      }
      context.observation.failwith = observed
      // With explicit limits Taquito skips its estimate, and only the preapply answer can stop the call.
      context.observation.explicitLimits = await expectRejected(context, owner, 'fail_string with explicit limits',
        () => contract.methodsObject.fail_string!().send({ fee: 5000, gasLimit: 6000, storageLimit: 0 }))
      // A call that succeeds after the failures shows the account still works.
      await sendApplied(context, owner, 'increment after failures', ['transaction'], () => contract.methodsObject.increment!(1).send())
    }
  }
]
