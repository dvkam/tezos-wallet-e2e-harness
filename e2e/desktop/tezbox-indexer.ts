import { z } from 'zod'

const account = z.string().regex(/^tz1[1-9A-HJ-NP-Za-km-z]{33}$/)
const mutez = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative())
const block = z.object({ level_info: z.object({ level: z.number().int(), cycle: z.number().int() }) })
const emptySandboxCollections = new Set([
  '/indexer/v1/contracts',
  '/indexer/v1/delegates',
  '/indexer/v1/tokens/balances',
  '/indexer/v1/staking/unstake_requests'
])

export function createTezboxIndexer(rpc: (path: string) => Promise<unknown>, fundedAccount: string) {
  const address = account.parse(fundedAccount)
  return async (url: URL): Promise<unknown[] | number | undefined> => {
    const { pathname, searchParams } = url
    if (pathname === '/indexer/v1/blocks') {
      const { level_info: { level, cycle } } = block.parse(await rpc('/chains/main/blocks/head/metadata'))
      return [{ level, cycle }]
    }
    if (pathname === '/indexer/v1/accounts' && searchParams.get('address.in') === address) {
      const balance = mutez.parse(await rpc('/chains/main/blocks/head/context/contracts/' + address + '/balance'))
      return [{ address, balance, delegate: null, stakedBalance: 0, unstakedBalance: 0, rollupBonds: 0, smartRollupBonds: 0 }]
    }
    // The freshly funded account has no delegation, tokens or stake, and the scenario deploys no multisigs.
    if (emptySandboxCollections.has(pathname)) return []
    // Amami asks for the number of such contracts as well as the list.
    if (pathname === '/indexer/v1/contracts/count') return 0
  }
}
