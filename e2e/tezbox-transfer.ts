import { z } from 'zod'
import { sandboxChain } from '../src/sandbox-chain.ts'

export async function verifyRecipientDelta(rpc: (path: string) => Promise<unknown>, inclusionLevel: number) {
  const level = z.number().int().positive().parse(inclusionLevel)
  const balance = async (block: number) => BigInt(z.string().regex(/^\d+$/).parse(
    await rpc('/chains/main/blocks/' + block + '/context/contracts/' + sandboxChain.recipient + '/balance')
  ))
  const [before, after] = await Promise.all([balance(level - 1), balance(level)])
  if (after - before !== BigInt(sandboxChain.amountMutez)) {
    throw new Error('Tezbox recipient balance delta does not match the transfer at level ' + level)
  }
  return { recipientBefore: String(before), recipientAfter: String(after) }
}
