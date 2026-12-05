import { z } from 'zod'
import bs58check from 'bs58check'

const natural = z.string().regex(/^\d+$/).transform(BigInt)
export const addressSchema = z.string().refine(value => {
  try {
    const decoded = bs58check.decode(value)
    return /^tz[1-4]/.test(value) && decoded.length === 23
  } catch { return false }
}, 'Expected an implicit Tezos address')

export const transferPlan = z.object({
  source: addressSchema,
  recipient: addressSchema,
  amountMutez: z.number().int().min(1).max(100_000),
  maxFeeMutez: z.number().int().min(1).max(10_000),
  maxBurnMutez: z.number().int().min(0).max(100_000)
})
export type TransferPlan = z.infer<typeof transferPlan>

export function requireLiveTransfer(input: unknown, optIn: unknown, fixtureAddress: string): TransferPlan {
  if (optIn !== 'YES') throw new Error('Live transfer requires SHADOWNET_LIVE_TRANSFER=YES')
  const plan = transferPlan.parse(input)
  if (plan.source === fixtureAddress || plan.recipient === fixtureAddress) {
    throw new Error('The public fixture cannot be the source or recipient on Shadownet')
  }
  if (plan.source === plan.recipient) throw new Error('Use a fresh, distinct recipient')
  return plan
}

const content = z.object({ kind: z.string(), source: z.string() }).passthrough()
const transaction = content.extend({
  kind: z.literal('transaction'), destination: z.string(), amount: natural
})

function transferContents(raw: unknown, plan: TransferPlan, publicKey: string) {
  const contents = z.array(content).parse(raw)
  const kinds = contents.map(op => op.kind).join(',')
  if (kinds !== 'transaction' && kinds !== 'reveal,transaction') throw new Error('Expected one transfer and at most one preceding reveal')
  const last = transaction.parse(contents.at(-1))
  if (last.source !== plan.source || last.destination !== plan.recipient || last.amount !== BigInt(plan.amountMutez) ||
      last.parameters != null) throw new Error('Unexpected transfer source, destination, amount or parameters')
  const [first] = contents
  if (contents.length === 2 && (first?.source !== plan.source || first.public_key !== publicKey)) {
    throw new Error('Unexpected reveal identity')
  }
  return contents
}

export function verifyAppliedTransfer(raw: unknown, hash: string, plan: TransferPlan, publicKey: string) {
  const receipt = z.object({ hash: z.literal(hash), contents: z.unknown() }).passthrough().parse(raw)
  const contents = transferContents(receipt.contents, plan, publicKey)
  for (const { metadata } of contents) {
    z.object({ operation_result: z.object({ status: z.literal('applied') }) }).parse(metadata)
  }
  return { receipt, transaction: contents.at(-1)! }
}

export function verifyTransferLimits(raw: unknown, plan: TransferPlan, publicKey: string, costPerByte: bigint) {
  const contents = transferContents(raw, plan, publicKey)
  let fees = 0n
  let storage = 0n
  for (const op of contents) {
    fees += natural.parse(op.fee)
    storage += natural.parse(op.storage_limit)
  }
  if (costPerByte <= 0n || fees > BigInt(plan.maxFeeMutez) || storage * costPerByte > BigInt(plan.maxBurnMutez)) {
    throw new Error('Signed operation exceeds fee or storage-burn ceiling')
  }
}
