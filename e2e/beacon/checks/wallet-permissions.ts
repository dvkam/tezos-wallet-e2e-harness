// Permission storage checks: one wallet paired with two dApps that were granted the same account.
import { failed, firstAccount, nodes, pairP2P, secondAccount, sign, verdict, type Environment, type RelayCheck } from './scenario.ts'

type Row = { accountIdentifier: string; senderId: string; address: string; appMetadata: { senderId: string; name: string } }

async function twoDapps(environment: Environment) {
  const group = await environment.matrix(2)
  const wallet = await environment.peer('wallet', 'Wallet', { matrixNodes: nodes(group) })
  const first = await environment.peer('dapp', 'dApp A', { matrixNodes: nodes(group) })
  const second = await environment.peer('dapp', 'dApp B', { matrixNodes: nodes(group) })
  const problems: string[] = []
  for (const [name, dapp] of [['dApp A', first], ['dApp B', second]] as const) {
    const paired = await pairP2P(dapp, wallet)
    if (failed(paired)) problems.push('pairing ' + name + ' failed: ' + failed(paired))
  }
  const rows = await wallet.call('getPermissions') as Row[]
  const peers = await wallet.call('getPeers') as { name: string; publicKey: string; senderId?: string }[]
  const rowOf = (list: readonly Row[], name: string) => list.find(row => row.appMetadata.name === name)
  if (!rowOf(rows, 'dApp A') || !rowOf(rows, 'dApp B')) problems.push('the wallet does not hold a permission for each dApp')
  else if (rowOf(rows, 'dApp A')!.accountIdentifier !== rowOf(rows, 'dApp B')!.accountIdentifier) problems.push('the two permissions are not for the same account')
  return { wallet, first, second, rows, peers, rowOf, problems }
}
const summary = (rows: readonly Row[]) => rows.map(row => ({ dapp: row.appMetadata.name, address: row.address, senderId: row.senderId, appSenderId: row.appMetadata.senderId }))

export const walletPermissionChecks: readonly RelayCheck[] = [
  {
    id: 'wallet.permissions.remove-peer',
    async run(environment) {
      const { wallet, second, rows, peers, rowOf, problems } = await twoDapps(environment)
      const peer = peers.find(candidate => candidate.name === 'dApp A')
      if (problems.length || !peer) return verdict([...problems, ...(peer ? [] : ['the wallet does not list dApp A as a peer'])], { rows: summary(rows) }, '')
      await wallet.call('removePeer', peer)
      const after = await wallet.call('getPermissions') as Row[]
      if (rowOf(after, 'dApp A')) problems.push('the removed dApp still has a permission')
      if (!rowOf(after, 'dApp B')) problems.push('removing dApp A also removed the permission of dApp B')
      const signed = await sign(second)
      if (failed(signed)) problems.push('dApp B can no longer sign: ' + failed(signed))
      return verdict(problems, { before: summary(rows), after: summary(after), signByOtherDapp: failed(signed) ?? 'ok' },
        'Removing one dApp keeps the other dApp\'s permission for the same account, and that dApp can still sign')
    }
  },
  {
    id: 'wallet.permissions.change-account',
    async run(environment) {
      const { wallet, second, rows, rowOf, problems } = await twoDapps(environment)
      if (problems.length) return verdict(problems, { rows: summary(rows) }, '')
      if (!(await wallet.command('capabilities') as { changeAccount: boolean }).changeAccount) {
        return { status: 'not-applicable', detail: 'This version has no WalletClient.changeAccount' }
      }
      await wallet.call('changeAccount', rowOf(rows, 'dApp A')!.senderId, {
        address: secondAccount.address, publicKey: secondAccount.publicKey, network: { type: 'mainnet' }, scopes: ['operation_request', 'sign'], walletType: 'implicit'
      })
      const after = await wallet.call('getPermissions') as Row[]
      if (rowOf(after, 'dApp A')?.address !== secondAccount.address) problems.push('dApp A does not hold the new account')
      if (rowOf(after, 'dApp B')?.address !== firstAccount.address) problems.push('changing the account of dApp A removed or changed the permission of dApp B')
      const signed = await sign(second)
      if (failed(signed)) problems.push('dApp B can no longer sign: ' + failed(signed))
      return verdict(problems, { before: summary(rows), after: summary(after), signByOtherDapp: failed(signed) ?? 'ok' },
        'Changing the account for one dApp keeps the other dApp\'s permission for the old account')
    }
  },
  {
    id: 'wallet.permissions.both-sender-ids',
    async run(environment) {
      const { wallet, rows, peers, rowOf, problems } = await twoDapps(environment)
      const peer = peers.find(candidate => candidate.name === 'dApp A')
      const own = rowOf(rows, 'dApp A')
      if (problems.length || !peer || !own) return verdict([...problems, 'the wallet does not list dApp A'], { rows: summary(rows) }, '')
      const stored = await wallet.command('storage') as Record<string, string>
      const key = Object.keys(stored).find(candidate => candidate.endsWith('beacon:permissions'))
      if (!key) return { status: 'fail', detail: 'The wallet storage has no permission list' }
      // Rows as other code may have written them: the two sender fields disagree.
      const list = JSON.parse(stored[key]!) as Row[]
      list.push({ ...own, accountIdentifier: 'suite-sender-only', appMetadata: { ...own.appMetadata, senderId: 'suite-other-sender', name: 'sender field only' } })
      list.push({ ...own, accountIdentifier: 'suite-unrelated', senderId: 'suite-other-sender', appMetadata: { ...own.appMetadata, senderId: 'suite-other-sender', name: 'unrelated' } })
      await wallet.command('setStorage', { key, value: JSON.stringify(list) })
      await wallet.call('removePeer', peer)
      const after = await wallet.call('getPermissions') as Row[]
      if (rowOf(after, 'dApp A')) problems.push('the removed dApp still has its own permission')
      if (rowOf(after, 'sender field only')) problems.push('a permission whose senderId names the removed dApp stayed in storage')
      if (!rowOf(after, 'unrelated')) problems.push('a permission of an unrelated sender was removed')
      if (!rowOf(after, 'dApp B')) problems.push('the permission of dApp B was removed')
      return verdict(problems, { after: summary(after) }, 'Removing a dApp removes the rows that name it in either sender field and no others')
    }
  }
]
