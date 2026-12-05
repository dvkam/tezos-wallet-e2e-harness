import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { readRpc, proveShadownet, shadownet } from '../lib/shadownet.ts'
import { openTransferJournal } from '../e2e/shadownet-journal.ts'
import { findConfirmedTransfer } from '../e2e/shadownet-receipt.ts'
import { requireLiveTransfer } from '../lib/bounded-transfer.ts'

try {
  const [, , source] = process.argv
  if (process.argv.length !== 3 || source === undefined) throw new Error('Usage: npm run shadownet:reconcile -- <source address>')
  const journal = await openTransferJournal(path.join(homedir(), '.tezos-wallet-e2e', 'shadownet'), source)
  const entry = await journal.read()
  if (entry.plan.source !== source) throw new Error('Source does not match the journal')
  requireLiveTransfer(entry.plan, 'YES', JSON.parse(await readFile('fixtures/account.json', 'utf8')).address)
  if (!entry.hash) throw new Error('No known operation hash; the journal remains reserved')
  const proof = await proveShadownet(shadownet)
  const receipt = await findConfirmedTransfer(
    request => readRpc(proof.providers[0].rpc, request), request => readRpc(proof.providers[1].rpc, request),
    entry.hash, entry.firstLevel, entry.plan, entry.publicKey
  )
  if (!receipt) throw new Error('No confirmed receipt in the bounded window; the journal remains reserved')
  await journal.confirm(entry)
  console.log(JSON.stringify(receipt, null, 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
