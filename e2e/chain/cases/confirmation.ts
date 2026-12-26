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
    title: 'Contract API confirmations at 1 and 3 blocks, finality of the inclusion block, and the timeout for an operation that is never included',
    accounts: { owner: { tez: 10 }, recipient: { tez: 0 }, stuck: { tez: 5 } },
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

      // An operation the node accepts and no baker includes, because its fee is one mutez.
      // confirmation() must give up after the timeout it was given. The clock here judges that.
      const stuck = context.accounts.stuck!
      await sendApplied(context, stuck, 'reveal of the second account', [], () => context.toolkit(stuck).contract.reveal({}))
      const from = await context.raw.level()
      const never = await context.toolkit(stuck).contract.transfer({ to: context.accounts.recipient!.address, amount: 1, fee: 1, gasLimit: 4000, storageLimit: 300 })
      const timeoutSeconds = 6
      const graceSeconds = 15
      const asked = Date.now()
      const settled = await Promise.race([
        never.confirmation(1, timeoutSeconds).then(() => ({ thrown: false as const }), error => withoutMessage(describeError(error))),
        sleep((timeoutSeconds + graceSeconds) * 1000).then(() => 'still pending' as const)
      ])
      const waitedMs = Date.now() - asked
      context.check('node: the operation with a fee of one mutez is in no block while Taquito waits',
        await context.raw.absentBetween(never.hash, from, await context.raw.level()), never.hash)
      context.check('confirmation() with a timeout of ' + timeoutSeconds + ' seconds gives up on an operation that is in no block, at most ' + graceSeconds + ' seconds late',
        settled !== 'still pending' && settled.thrown, { settled, waitedMs })
      context.check('confirmation() does not give up before its timeout has passed', settled === 'still pending' || waitedMs >= timeoutSeconds * 1000, { waitedMs })
      context.observation.neverIncluded = settled
      context.evidence.neverIncluded = { hash: never.hash, waitedMs }
    }
  },
  {
    id: 'confirmation.wallet-api',
    title: 'Wallet API confirmations, status and receipt against the node, also for a transaction the node stores as failed',
    accounts: { owner: { tez: 10 }, recipient: { tez: 0 }, failing: { tez: 5 }, stuck: { tez: 5 } },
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

      // A transaction that is in a block with status failed: a transfer of more than the balance.
      // Taquito does not send one, so octez-client injects it with --force. Taquito then reads the
      // status of that operation, and the receipt the node stores says what it must be.
      const failing = context.accounts.failing!
      await sendApplied(context, failing, 'reveal of the second account', [], () => context.toolkit(failing).contract.reveal({}))
      await context.octez('import', 'secret', 'key', 'sdk-wallet-failing', 'unencrypted:' + failing.secretKey, '--force')
      const from = await context.raw.level()
      const injected = await context.octez('--wait', 'none', 'transfer', '50', 'from', 'sdk-wallet-failing', 'to', context.accounts.recipient!.address,
        '--force', '--fee', '0.005', '--gas-limit', '4000', '--storage-limit', '300', '--burn-cap', '1')
      const forcedHash = /Operation hash is '(o[1-9A-HJ-NP-Za-km-z]{50})'/.exec(injected)?.[1]
      context.check('octez-client injected the forced transfer', forcedHash !== undefined, injected.slice(-400))
      if (forcedHash) {
        const forced = await context.raw.findOperation(forcedHash, from)
        context.equal('node: the forced transfer of more than the balance is in a block with status failed',
          summarizeReceipt(forced.operation).map(content => [content.kind, content.status]), [['transaction', 'failed']])
        const viaTaquito = await tezos.operation.createTransactionOperation(forcedHash, { blockIdentifier: forced.block })
        await viaTaquito.confirmation(1)
        context.equal('Taquito reports the status the node stores for the failed transaction', await viaTaquito.status(), 'failed')
        context.evidence.failed = { hash: forcedHash, level: forced.level }
      }

      // An operation the node accepts and no baker includes, because its fee is one mutez. The wallet
      // API takes its timeout from the configuration. The clock here starts before the send, because
      // the wallet operation starts to wait when it is created.
      const stuck = context.accounts.stuck!
      await sendApplied(context, stuck, 'reveal of the third account', [], () => context.toolkit(stuck).contract.reveal({}))
      const timeoutSeconds = 6
      const graceSeconds = 15
      const impatient = context.toolkit(stuck)
      impatient.setProvider({ config: { confirmationPollingTimeoutSecond: timeoutSeconds } })
      const sentFrom = await context.raw.level()
      const asked = Date.now()
      const never = await impatient.wallet.transfer({ to: context.accounts.recipient!.address, amount: 1, fee: 1, gasLimit: 4000, storageLimit: 300 }).send()
      const settled = await Promise.race([
        never.confirmation(1).then(() => ({ thrown: false as const }), error => withoutMessage(describeError(error))),
        sleep((timeoutSeconds + graceSeconds) * 1000).then(() => 'still pending' as const)
      ])
      const waitedMs = Date.now() - asked
      context.check('node: the wallet operation with a fee of one mutez is in no block while Taquito waits',
        await context.raw.absentBetween(never.opHash, sentFrom, await context.raw.level()), never.opHash)
      context.check('wallet confirmation() with a polling timeout of ' + timeoutSeconds + ' seconds gives up on an operation that is in no block, at most ' + graceSeconds + ' seconds late',
        settled !== 'still pending' && settled.thrown, { settled, waitedMs })
      context.check('wallet confirmation() does not give up before its timeout has passed', settled === 'still pending' || waitedMs >= timeoutSeconds * 1000, { waitedMs })
      context.observation.neverIncluded = settled
      context.evidence.neverIncluded = { hash: never.opHash, waitedMs }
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
      const settledEarly = [false, false]
      const pending = [viaContract.confirmation(3), viaWallet.confirmation(3)].map((promise, index) =>
        (promise as Promise<unknown>).then(() => ({ thrown: false as const }), error => withoutMessage(describeError(error)))
          .finally(() => { settledEarly[index] = true }))
      // The node drops its mempool when it stops. Restart only once both operations are in a block,
      // so the case is about confirmations that are pending, not about operations that were lost.
      const foundContract = await context.raw.findOperation(viaContract.hash, start)
      const foundWallet = await context.raw.findOperation(viaWallet.opHash, start)
      // The case is about confirmations that are waiting when the node goes away. Both must still
      // be waiting now, and the node must really go away: a raw request has to fail.
      context.equal('both confirmations are still pending when the node is restarted', [...settledEarly], [false, false])
      const probes = { asked: 0, failed: 0, running: true }
      const probing = (async () => {
        while (probes.running) {
          probes.asked++
          await Promise.race([context.raw.level(), sleep(1000).then(() => { throw new Error('no answer within one second') })]).catch(() => { probes.failed++ })
          await sleep(100)
        }
      })()
      context.evidence.restart = (await context.exec(['asctl', 'restart', 'node'], 120_000)).trim()
      const waitUntil = Date.now() + 15_000
      while (probes.failed === 0 && Date.now() < waitUntil) await sleep(100)
      probes.running = false
      await probing
      context.check('a raw request to the node failed while it restarted', probes.failed > 0, { asked: probes.asked, failed: probes.failed })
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
