import { contracts } from '../contracts.ts'
import { describeError } from '../errors.ts'
import type { CaseContext, ChainCase, Included } from '../harness.ts'
import { allocationBurnMutez, originateSink, resultOf, sendApplied, sinkInit } from './shared.ts'

type EstimateLike = {
  gasLimit: number; storageLimit: number; suggestedFeeMutez: number; burnFeeMutez: number
  minimalFeeMutez: number; totalCost: number; usingBaseFeeMutez: number
}
const fields = (estimate: EstimateLike) => ({
  gasLimit: estimate.gasLimit, storageLimit: estimate.storageLimit, suggestedFeeMutez: estimate.suggestedFeeMutez,
  burnFeeMutez: estimate.burnFeeMutez, minimalFeeMutez: estimate.minimalFeeMutez, totalCost: estimate.totalCost,
  usingBaseFeeMutez: estimate.usingBaseFeeMutez
})

// Compares what Taquito estimated with what the node charged for the operation it then sent.
async function compare(context: CaseContext, label: string, estimates: EstimateLike[], found: Included) {
  const contents = found.operation.contents
  context.equal(label + ': one estimate per content', estimates.length, contents.length)
  let totalFee = 0n
  let totalGas = 0n
  const rows = contents.map((content, index) => {
    const estimate = estimates[index]!
    const result = resultOf(content)
    const consumed = BigInt(result.consumed_milligas ?? '0')
    const stored = BigInt(result.paid_storage_size_diff ?? '0') * 250n +
      (result.allocated_destination_contract ? allocationBurnMutez : 0n) +
      BigInt(result.originated_contracts?.length ?? 0) * allocationBurnMutez
    totalFee += BigInt(String(content.fee))
    totalGas += BigInt(String(content.gas_limit))
    context.equal(label + '[' + index + ']: Taquito sent the gas limit it estimated', String(content.gas_limit), String(estimate.gasLimit))
    context.equal(label + '[' + index + ']: Taquito sent the storage limit it estimated', String(content.storage_limit), String(estimate.storageLimit))
    context.equal(label + '[' + index + ']: Taquito sent the fee it suggested', String(content.fee), String(estimate.suggestedFeeMutez))
    context.check(label + '[' + index + ']: the gas limit covers the gas the node consumed', BigInt(estimate.gasLimit) * 1000n >= consumed,
      { gasLimit: estimate.gasLimit, consumed })
    context.check(label + '[' + index + ']: the estimated burn covers the burn the node charged', BigInt(estimate.burnFeeMutez) >= stored,
      { estimated: estimate.burnFeeMutez, charged: stored })
    context.check(label + '[' + index + ']: the storage limit covers the bytes the node charged', BigInt(estimate.storageLimit) * 250n >= stored)
    return {
      kind: content.kind, estimate: fields(estimate), consumedMilligas: consumed.toString(),
      gasMarginMilligas: (BigInt(estimate.gasLimit) * 1000n - consumed).toString(),
      burnMarginMutez: (BigInt(estimate.burnFeeMutez) - stored).toString()
    }
  })
  // The node's own minimum: flat fee, plus a price per gas unit and per byte of the signed operation.
  const filter = await context.raw.mempoolFilter()
  const forged = await context.raw.forgeOperation(found.operation.branch,
    contents.map(({ metadata: _metadata, ...content }) => content))
  const bytes = BigInt(forged.length / 2 + 64)
  const price = ([numerator, denominator]: [string, string], units: bigint) =>
    (BigInt(numerator) * units + BigInt(denominator) * 1000n - 1n) / (BigInt(denominator) * 1000n)
  const minimum = BigInt(filter.minimal_fees) + price(filter.minimal_nanotez_per_gas_unit, totalGas) + price(filter.minimal_nanotez_per_byte, bytes)
  context.check(label + ': the fee is at least the node minimum', totalFee >= minimum, { totalFee, minimum })
  return { contents: rows, feeAboveNodeMinimum: (totalFee - minimum).toString() }
}

export const estimationCases: ChainCase[] = [
  {
    id: 'estimate.vs-actual',
    title: 'Estimates for an origination, transfers, a call and a batch against what the node charged',
    accounts: { owner: { tez: 60 }, allocated: { tez: 1 }, fresh: { tez: 0 }, batchFresh: { tez: 0 } },
    async run(context) {
      const { owner, allocated, fresh, batchFresh } = context.accounts as Required<typeof context.accounts>
      const tezos = context.toolkit(owner)
      await sendApplied(context, owner!, 'reveal', [], () => tezos.contract.reveal({}))
      const observed: Record<string, unknown> = {}

      const originationEstimate = await tezos.estimate.originate({ code: contracts.sink.code, init: sinkInit })
      const { address, found: origination } = await originateSink(context, owner!, tezos)
      observed.origination = await compare(context, 'origination', [originationEstimate], origination)

      for (const [label, to] of [['transferToAllocated', allocated!.address], ['transferToNewAddress', fresh!.address]] as const) {
        const estimate = await tezos.estimate.transfer({ to, amount: 1 })
        const { found } = await sendApplied(context, owner!, label, ['transaction'], () => tezos.contract.transfer({ to, amount: 1 }))
        observed[label] = await compare(context, label, [estimate], found)
      }

      const contract = await tezos.contract.at(address)
      const callEstimate = await tezos.estimate.contractCall(contract.methodsObject.increment!(3))
      const call = await sendApplied(context, owner!, 'call', ['transaction'], () => contract.methodsObject.increment!(3).send())
      observed.call = await compare(context, 'call', [callEstimate], call.found)

      const batchParams = [
        { kind: 'transaction' as const, to: batchFresh!.address, amount: 1 },
        { kind: 'transaction' as const, ...contract.methodsObject.increment!(4).toTransferParams() },
        { kind: 'origination' as const, code: contracts.sink.code, init: sinkInit }
      ]
      const batchEstimates = await tezos.estimate.batch(batchParams as never)
      const batch = await sendApplied(context, owner!, 'batch', ['transaction', 'transaction', 'origination'],
        () => tezos.contract.batch(batchParams as never).send())
      observed.batch = await compare(context, 'batch', batchEstimates, batch.found)
      context.observation.estimates = observed
    }
  },
  {
    id: 'estimate.mempool-filter',
    title: 'Fee estimates when the mempool filter returns odd values',
    accounts: { owner: { tez: 10 }, recipient: { tez: 1 } },
    async run(context) {
      const owner = context.accounts.owner!
      const recipient = context.accounts.recipient!
      await sendApplied(context, owner, 'reveal', [], () => context.toolkit(owner).contract.reveal({}))
      const direct = await context.toolkit(owner).estimate.transfer({ to: recipient.address, amount: 1 })
      type Filter = Record<string, unknown>
      const variants: [string, (filter: Filter) => unknown][] = [
        ['unchanged', filter => filter],
        ['negativeMinimalFees', filter => ({ ...filter, minimal_fees: '-100' })],
        ['fractionalMinimalFees', filter => ({ ...filter, minimal_fees: '100.5' })],
        ['textMinimalFees', filter => ({ ...filter, minimal_fees: 'abc' })],
        ['tenfoldGasPrice', filter => ({ ...filter, minimal_nanotez_per_gas_unit: ['1000', '1'] })],
        ['negativeGasPrice', filter => ({ ...filter, minimal_nanotez_per_gas_unit: ['-100', '1'] })],
        ['zeroDenominator', filter => ({ ...filter, minimal_nanotez_per_gas_unit: ['100', '0'] })],
        ['threeEntryRatio', filter => ({ ...filter, minimal_nanotez_per_byte: ['2000', '1', '7'] })],
        ['halvedBytePrice', filter => ({ ...filter, minimal_nanotez_per_byte: ['1000', '2'] })],
        ['emptyObject', () => ({})]
      ]
      const observed: Record<string, unknown> = {}
      let filterRequests = 0
      for (const [label, transform] of variants) {
        const proxy = await context.proxy()
        proxy.fault(label, request => request.path === '/chains/main/mempool/filter', { kind: 'rewrite', transform: body => transform(body as Filter) }, 100)
        try {
          const estimate = await context.toolkit(owner, proxy.origin).estimate.transfer({ to: recipient.address, amount: 1 })
          observed[label] = { suggestedFeeMutez: estimate.suggestedFeeMutez, minimalFeeMutez: estimate.minimalFeeMutez, gasLimit: estimate.gasLimit }
        } catch (error) {
          observed[label] = describeError(error)
        }
        const requests = proxy.count(entry => entry.path === '/chains/main/mempool/filter')
        // A lane that does not read the filter says so in the observation below. One that reads it must have got the rewritten one.
        if (requests > 0) context.equal(label + ': the proxy rewrote every mempool filter Taquito read', proxy.applied(label), requests)
        filterRequests += requests
        await proxy.close()
      }
      context.equal('an untouched filter gives the estimate of a direct connection', observed.unchanged,
        { suggestedFeeMutez: direct.suggestedFeeMutez, minimalFeeMutez: direct.minimalFeeMutez, gasLimit: direct.gasLimit })
      context.observation.fees = observed
      context.observation.readsTheFilter = filterRequests > 0
    }
  }
]
