import { z } from 'zod/mini'
import { desktopWalletNames } from '../lib/desktop-wallets.ts'

const consumerConfig = z.discriminatedUnion('picker', [
  z.object({ picker: z.literal('default') }),
  z.object({ picker: z.literal('custom'), extensionId: z.string().check(z.regex(/^[a-p]{32}$/)) }),
  z.object({ picker: z.literal('p2p'), wallet: z.enum(['kukai', ...desktopWalletNames]) })
])

export function parseConsumerConfig(parameters: URLSearchParams) {
  return consumerConfig.parse({
    picker: parameters.get('picker') ?? 'default',
    wallet: parameters.get('wallet') ?? undefined,
    extensionId: parameters.get('extensionId') ?? undefined
  })
}
