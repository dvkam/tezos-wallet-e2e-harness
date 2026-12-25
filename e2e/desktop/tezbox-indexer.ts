import { z } from 'zod'

const account = z.string().regex(/^tz1[1-9A-HJ-NP-Za-km-z]{33}$/)
const mutez = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative())
const block = z.object({ level_info: z.object({ level: z.number().int(), cycle: z.number().int() }) })
const operationHash = /^\/indexer\/v1\/operations\/(o[1-9A-HJ-NP-Za-km-z]{50})$/
const header = z.object({ level: z.number().int().positive() })
const managerOperations = z.array(z.object({
  hash: z.string(),
  contents: z.array(z.object({
    kind: z.string(), source: z.string(),
    metadata: z.object({ operation_result: z.object({ status: z.enum(['applied', 'failed', 'backtracked', 'skipped']) }) })
  }))
}))
const emptySandboxCollections = new Set([
  '/indexer/v1/contracts',
  '/indexer/v1/delegates',
  '/indexer/v1/tokens/balances',
  '/indexer/v1/staking/unstake_requests'
])

export function createTezboxIndexer(rpc: (path: string) => Promise<unknown>, fundedAccount: string) {
  const address = account.parse(fundedAccount)
  // The real indexer answers an empty list, not a 404, until a block holds the operation.
  async function operations(hash: string) {
    const head = header.parse(await rpc('/chains/main/blocks/head/header')).level
    // Block 1 activates the protocol and holds no operations.
    for (let level = head; level > 1; level--) {
      const groups = managerOperations.parse(await rpc('/chains/main/blocks/' + level + '/operations/3'))
      const group = groups.find(group => group.hash === hash)
      if (group) return group.contents.map(({ kind, source, metadata }) =>
        ({ type: kind, level, hash, sender: { address: source }, status: metadata.operation_result.status }))
    }
    return []
  }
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
    const hash = operationHash.exec(pathname)?.[1]
    if (hash) return operations(hash)
    // The freshly funded account has no delegation, tokens or stake, and the scenario deploys no multisigs.
    if (emptySandboxCollections.has(pathname)) return []
    // Amami asks for the number of such contracts as well as the list.
    if (pathname === '/indexer/v1/contracts/count') return 0
  }
}
