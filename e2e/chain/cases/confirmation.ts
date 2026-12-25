import { setTimeout as sleep } from 'node:timers/promises'
import { describeError, withoutMessage } from '../errors.ts'
import type { ChainCase } from '../harness.ts'
import { summarizeReceipt } from '../raw-rpc.ts'
import { sendApplied } from './shared.ts'

type WalletConfirmation = {
  block: { hash: string; header: { level: number } }
  expectedConfirmation: number
  currentConfirmation: number
  completed: boolean
  isInCurrentBranch(): Promise<boolean>
}

export const confirmationCases: ChainCase[] = [
  {
    id: 'confirmation.contract-api',
    title: 'Contract API confirmations at 1 and 3 blocks, and finality of the inclusion block',
    accounts: { owner: { tez: 10 }, recipient: { tez: 0 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const start = await context.raw.level()
      const operation = await tezos.contract.transfer({ to: context.accounts.recipient!.address, amount: 1 })
      const one = await operation.confirmation(1)
      const headAtOne = await context.raw.level()
      const found = await context.raw.findOperation(operation.hash, start)
      context.equal('the node stores reveal + transaction, applied',
        summarizeReceipt(found.operation).map(content => [content.kind, content.status]), [['reveal', 'applied'], ['transaction', 'applied']])
      context.check('one confirmation resolves once the inclusion block exists', headAtOne >= found.level, { headAtOne, level: found.level })
      const three = await operation.confirmation(3)
      const headAtThree = await context.raw.level()
      context.check('three confirmations resolve two blocks after inclusion', headAtThree >= found.level + 2, { headAtThree, level: found.level })
      context.equal('the inclusion block is still on the chain after two more blocks',
        await context.raw.get('/chains/main/blocks/' + found.level + '/hash'), found.block)
      context.equal('Taquito reports the inclusion level', operation.includedInBlock, found.level)
      context.observation.resolved = { one: Number(one) - found.level, three: Number(three) - found.level }
      context.observation.zero = await operation.confirmation(0).then(
        value => ({ thrown: false, value: Number(value) - found.level }), error => describeError(error))
    }
  },
  {
    id: 'confirmation.wallet-api',
    title: 'Wallet API confirmations, status and receipt against the node',
    accounts: { owner: { tez: 10 }, recipient: { tez: 0 } },
    async run(context) {
      const owner = context.accounts.owner!
      const tezos = context.toolkit(owner)
      const start = await context.raw.level()
      const operation = await tezos.wallet.transfer({ to: context.accounts.recipient!.address, amount: 1 }).send()
      const events: { current: number; expected: number; completed: boolean; distance: number }[] = []
      const levels: number[] = []
      const stream = new Promise<void>((resolve, reject) => {
        operation.confirmationObservable(3).subscribe({
          next(event: WalletConfirmation) {
            levels.push(event.block.header.level)
            events.push({ current: event.currentConfirmation, expected: event.expectedConfirmation, completed: event.completed, distance: 0 })
          },
          error: reject,
          complete: resolve
        })
      })
      const two = await operation.confirmation(2) as WalletConfirmation
      const found = await context.raw.findOperation(operation.opHash, start)
      context.equal('the node stores reveal + transaction, applied',
        summarizeReceipt(found.operation).map(content => [content.kind, content.status]), [['reveal', 'applied'], ['transaction', 'applied']])
      context.equal('two confirmations report the block one above inclusion', two.block.header.level, found.level + 1)
      context.equal('that block is on the chain', await context.raw.get('/chains/main/blocks/' + two.block.header.level + '/hash'), two.block.hash)
      context.equal('the operation is in the current branch', await two.isInCurrentBranch(), true)
      await stream
      events.forEach((event, index) => { event.distance = levels[index]! - found.level })
      context.equal('each event counts the blocks from inclusion to its head', events.map(event => event.current), events.map(event => event.distance + 1))
      context.equal('Taquito reports the status the node stores', await operation.status(), 'applied')
      const receipt = await operation.receipt()
      const fees = found.operation.contents.reduce((sum, content) => sum + BigInt(String(content.fee)), 0n)
      context.equal('the receipt totals the fees the node stores', String(receipt.totalFee), fees)
      context.observation.confirmation = { current: two.currentConfirmation, expected: two.expectedConfirmation, completed: two.completed }
      context.observation.events = events
    }
  },
  {
    id: 'node.outage-during-confirmation',
    title: 'The RPC drops every connection for seven seconds while confirmations are pending',
    accounts: { contractApi: { tez: 10 }, walletApi: { tez: 10 }, recipient: { tez: 0 } },
    async run(context) {
      const { contractApi, walletApi, recipient } = context.accounts as Required<typeof context.accounts>
      for (const [label, account, wallet] of [['contractApi', contractApi!, false], ['walletApi', walletApi!, true]] as const) {
        await sendApplied(context, account, label + ' reveal', [], () => context.toolkit(account).contract.reveal({}))
        const proxy = await context.proxy()
        const tezos = context.toolkit(account, proxy.origin)
        const start = await context.raw.level()
        const hash = wallet
          ? await tezos.wallet.transfer({ to: recipient!.address, amount: 1 }).send()
          : await tezos.contract.transfer({ to: recipient!.address, amount: 1 })
        const pending = hash.confirmation(2).then(() => ({ thrown: false as const }), error => withoutMessage(describeError(error)))
        const resume = proxy.outage()
        await sleep(7000)
        resume()
        const settled = await pending
        const found = await context.raw.findOperation('opHash' in hash ? hash.opHash : hash.hash, start)
        context.equal(label + ': the node applied the transfer', summarizeReceipt(found.operation).map(content => content.status), ['applied'])
        context.check(label + ': the proxy refused requests during the outage', proxy.count(entry => entry.outcome === 'outage') > 0)
        context.observation[label] = settled
        await proxy.close()
      }
    }
  },
  {
    id: 'node.restart-during-confirmation',
    title: 'The node restarts after inclusion, while three confirmations are pending',
    accounts: { contractApi: { tez: 10 }, walletApi: { tez: 10 }, recipient: { tez: 0 } },
    exclusive: true,
    timeoutMs: 300_000,
    async run(context) {
      const { contractApi, walletApi, recipient } = context.accounts as Required<typeof context.accounts>
      for (const account of [contractApi!, walletApi!]) {
        await sendApplied(context, account, account.name + ' reveal', [], () => context.toolkit(account).contract.reveal({}))
      }
      const start = await context.raw.waitForFreshHead()
      const viaContract = await context.toolkit(contractApi).contract.transfer({ to: recipient!.address, amount: 1 })
      const viaWallet = await context.toolkit(walletApi).wallet.transfer({ to: recipient!.address, amount: 1 }).send()
      const pending = [viaContract.confirmation(3), viaWallet.confirmation(3)].map(promise =>
        (promise as Promise<unknown>).then(() => ({ thrown: false as const }), error => withoutMessage(describeError(error))))
      // The node drops its mempool when it stops. Restart only once both operations are in a block,
      // so the case is about confirmations that are pending, not about operations that were lost.
      const foundContract = await context.raw.findOperation(viaContract.hash, start)
      const foundWallet = await context.raw.findOperation(viaWallet.opHash, start)
      context.evidence.restart = (await context.exec(['asctl', 'restart', 'node'], 120_000)).trim()
      const [contractOutcome, walletOutcome] = await Promise.all(pending)
      const deadline = Date.now() + 120_000
      for (;;) {
        try { await context.raw.level(); break }
        catch (error) { if (Date.now() > deadline) throw error; await sleep(1000) }
      }
      context.equal('the inclusion blocks survived the restart',
        [await context.raw.get('/chains/main/blocks/' + foundContract.level + '/hash'), await context.raw.get('/chains/main/blocks/' + foundWallet.level + '/hash')],
        [foundContract.block, foundWallet.block])
      context.equal('contract API: the node applied the transfer', summarizeReceipt(foundContract.operation).map(content => content.status), ['applied'])
      context.equal('wallet API: the node applied the transfer', summarizeReceipt(foundWallet.operation).map(content => content.status), ['applied'])
      context.equal('the recipient holds both amounts', await context.raw.balance(recipient!.address), 2_000_000n)
      await context.raw.waitForLevel(Math.max(foundContract.level, foundWallet.level) + 2, 120_000)
      context.observation.contractApi = contractOutcome
      context.observation.walletApi = walletOutcome
    }
  }
]
