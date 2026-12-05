import { z } from 'zod'
import { verifyAppliedTransfer, verifyTransferLimits, type TransferPlan } from '../lib/bounded-transfer.ts'

type Rpc = (path: string) => Promise<unknown>
const hashSchema = z.string().regex(/^B[1-9A-HJ-NP-Za-km-z]{50}$/)
const base = '/chains/main/blocks/'
const header = z.object({ level: z.number().int().positive(), predecessor: hashSchema })
const receiptGroups = z.array(z.array(z.object({ hash: z.string() }).passthrough()))

function recipientChanges(value: unknown, recipient: string): string[] {
  if (value === null || typeof value !== 'object') return []
  const pairs = Object.entries(value)
  return pairs.flatMap(([key, child]) => {
    if (key !== 'balance_updates') return recipientChanges(child, recipient)
    return z.array(z.object({ contract: z.string().optional(), change: z.string().regex(/^-?\d+$/) }))
      .parse(child).filter(update => update.contract === recipient).map(update => update.change)
  })
}

export async function findConfirmedTransfer(
  primary: Rpc, observer: Rpc, hash: string, firstLevel: number, plan: TransferPlan, publicKey: string
) {
  const head = z.object({ level: z.number().int().positive() }).parse(await primary(base + 'head/header')).level
  // The journal stores the successor of the pre-approval tip; that tip can be replaced.
  for (let level = Math.max(1, firstLevel - 1); level <= Math.min(head - 2, firstLevel + 180); level++) {
    const block = hashSchema.parse(await primary(base + level + '/hash'))
    const [groups, inclusion] = await Promise.all([
      primary(base + block + '/operations').then(value => receiptGroups.parse(value)),
      primary(base + block + '/header').then(value => header.parse(value))
    ])
    if (inclusion.level !== level) throw new Error('Inclusion block level mismatch')
    const operations = groups.flat()
    const receipt = operations.find(operation => operation.hash === hash)
    if (!receipt) continue
    const { transaction } = verifyAppliedTransfer(receipt, hash, plan, publicKey)
    const constants = z.object({ cost_per_byte: z.string().regex(/^\d+$/) }).parse(await primary(base + block + '/context/constants'))
    verifyTransferLimits(receipt.contents, plan, publicKey, BigInt(constants.cost_per_byte))
    const expected = [String(plan.amountMutez)]
    const [metadata, recipientBefore, recipientAfter] = await Promise.all([
      primary(base + block + '/metadata'),
      primary(base + inclusion.predecessor + '/context/contracts/' + plan.recipient + '/balance'),
      primary(base + block + '/context/contracts/' + plan.recipient + '/balance')
    ])
    const changes = [...recipientChanges(operations, plan.recipient), ...recipientChanges(metadata, plan.recipient)]
    if (JSON.stringify(recipientChanges(transaction, plan.recipient)) !== JSON.stringify(expected) ||
        JSON.stringify(changes) !== JSON.stringify(expected) ||
        recipientBefore !== '0' || recipientAfter !== expected[0]) throw new Error('Recipient effects were not exclusive')
    const confirmationLevel = level + 2
    const [primaryInclusion, observerInclusion, primaryConfirmation, observerConfirmation] = await Promise.all([
      primary(base + level + '/hash'), observer(base + level + '/hash'),
      primary(base + confirmationLevel + '/hash'), observer(base + confirmationLevel + '/hash')
    ])
    if (primaryInclusion !== block || observerInclusion !== block ||
        !hashSchema.safeParse(primaryConfirmation).success || observerConfirmation !== primaryConfirmation) {
      throw new Error('Confirmation providers disagree or inclusion was reorganized')
    }
    const successor = header.parse(await primary(base + String(primaryConfirmation) + '/header'))
    const previous = header.parse(await primary(base + successor.predecessor + '/header'))
    if (successor.level !== confirmationLevel || previous.level !== level + 1 || previous.predecessor !== block) {
      throw new Error('Confirmation block is not a descendant of the inclusion block')
    }
    return { hash, receipt, level, block, predecessor: inclusion.predecessor, recipientBefore, recipientAfter,
      confirmation: { level: confirmationLevel, hash: primaryConfirmation, primaryInclusion, observerInclusion, primaryConfirmation, observerConfirmation } }
  }
}
