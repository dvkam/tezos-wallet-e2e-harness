import { TezosToolkit } from '@taquito/taquito'
import { NetworkType, SigningType } from '@ecadlabs/beacon-types'
import { tezosNetwork } from './account'
import { parseConsumerConfig } from './config'
import { describeError } from './errors'
import { createTempleWallet } from './temple-wallet'
import { requestPayloads } from './request-payloads'

const config = parseConsumerConfig(new URLSearchParams(location.search))
const output = document.querySelector('#result')
if (!(output instanceof HTMLElement)) throw new Error('Request controls are missing')
const result: HTMLElement = output

const wallet = createTempleWallet('Temple request types', { type: NetworkType.MAINNET }, config)
const tezos = new TezosToolkit('https://prod.tcinfra.net/rpc/mainnet')
tezos.setWalletProvider(wallet)

type Operation = 'permission' | 'sign-raw' | 'sign-operation' | 'operation' | 'account'
let sequence = 0
async function run(operation: Operation, action: () => Promise<unknown>): Promise<void> {
  const requestSequence = ++sequence
  result.textContent = JSON.stringify({ operation, sequence: requestSequence, status: 'pending' })
  try {
    const value = await action()
    result.textContent = JSON.stringify({ operation, sequence: requestSequence, status: 'passed', value })
  } catch (error: unknown) {
    result.textContent = JSON.stringify({ operation, sequence: requestSequence, status: 'rejected', error: describeError(error), errorShape: errorShape(error) })
  }
}
// The raw error a dApp receives. describeError() normalizes it, which would hide a changed error class.
function errorShape(error: unknown) {
  if (error === null || typeof error !== 'object') return { type: typeof error }
  const field = (key: string) => { const value: unknown = Reflect.get(error, key); return typeof value === 'string' ? value : null }
  return {
    constructorName: error.constructor?.name ?? null, name: field('name'), errorType: field('errorType'),
    code: field('code'), isError: error instanceof Error
  }
}
async function activeAccount() {
  const account = await wallet.client.getActiveAccount()
  return account ? { address: account.address, network: tezosNetwork(account).type } : null
}
const sign = (payload: string, signingType: SigningType) => async () => ({
  requestedPayload: payload,
  response: await wallet.client.requestSignPayload({ payload, signingType })
})
const actions: Record<Operation, () => Promise<unknown>> = {
  permission: async () => { await wallet.requestPermissions(); return activeAccount() },
  'sign-raw': sign(requestPayloads.raw, SigningType.RAW),
  'sign-operation': sign(requestPayloads.operation, SigningType.OPERATION),
  // The fixture account is unfunded and the spec rejects this request. A returned hash means it was broadcast.
  operation: async () => {
    const sent = await tezos.wallet.transfer({ to: requestPayloads.recipient, amount: 1, mutez: true }).send()
    return { broadcastHash: sent.opHash }
  },
  account: activeAccount
}
for (const [id, action] of Object.entries(actions) as [Operation, () => Promise<unknown>][]) {
  const button = document.getElementById(id)
  if (!button) throw new Error('Missing action ' + id)
  button.addEventListener('click', () => { void run(id, action) })
}
result.dataset.ready = 'true'
