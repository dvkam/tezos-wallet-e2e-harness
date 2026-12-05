import { expect, test, type BrowserContext } from '@playwright/test'
import { constants } from 'node:fs'
import { open, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import bs58check from 'bs58check'
import nacl from 'tweetnacl'
import { captureFailure, fixture, launchTemple, onboard, templeProfile, traceStep } from './temple-browser'
import { observeSandboxHealth, requestOrigin } from './sandbox-health'
import { startTezbox } from './tezbox'
import { startReadOnlyGateway } from './shadownet-gateway'
import { proveShadownet, readRpc, shadownet } from '../lib/shadownet'
import { sandboxChain } from '../src/sandbox-chain'
import { deriveAddress } from '../lib/oracle'
import { requireLiveTransfer, transferPlan, type TransferPlan } from '../lib/bounded-transfer'
import { openTransferJournal } from './shadownet-journal'
import { createOneShotInjection } from './shadownet-injection'
import { findConfirmedTransfer } from './shadownet-receipt'
import { driveBoundedTransfer } from './bounded-transfer-flow'

const control = process.env.TEMPLE_SANDBOX_MODE === 'shadownet-control'
const credentialSchema = z.object({ mnemonic: z.string().regex(/^[a-z]+(?: [a-z]+){11}$/), publicKey: z.string() })

async function credentials(sourceRoot: string, plan: TransferPlan) {
  const filename = process.env.SHADOWNET_CREDENTIAL_FILE
  if (!filename || !path.isAbsolute(filename)) throw new Error('Set SHADOWNET_CREDENTIAL_FILE to a private absolute file path outside the checkout')
  const resolved = await realpath(filename)
  const relative = path.relative(await realpath(sourceRoot), resolved)
  if (relative === '' || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
    throw new Error('Credential file must be outside the checkout')
  }
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 4096) {
      throw new Error('Credential file must be a small private owner-only file')
    }
    try {
      const account = credentialSchema.parse(JSON.parse(await handle.readFile('utf8')))
      if (deriveAddress(account.publicKey) !== plan.source) throw new Error()
      return account
    } catch { throw new Error('Malformed credentials or public key does not match the selected source') }
  } finally { await handle.close() }
}

test('Temple requests one bounded transfer and independently reconciles it', async ({}, info) => {
  const appOrigin = z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).parse(process.env.TEMPLE_APP_ORIGIN)
  const profile = await templeProfile()
  let sandbox: Awaited<ReturnType<typeof startTezbox>> | undefined
  let gateway: Awaited<ReturnType<typeof startReadOnlyGateway>> | undefined
  let browser: BrowserContext | undefined
  let tracing = false
  let health: ReturnType<typeof observeSandboxHealth> | undefined
  let receiptFailure: unknown
  const evidence: Record<string, unknown> = {
    workflow: 'failed', transfer: 'not-attempted', rpc: 'not-verified', mode: control ? 'tezbox-control' : 'live'
  }
  try {
    const live = !control && requireLiveTransfer({
      source: process.env.SHADOWNET_SOURCE, recipient: process.env.SHADOWNET_RECIPIENT,
      amountMutez: Number(process.env.SHADOWNET_AMOUNT_MUTEZ),
      maxFeeMutez: Number(process.env.SHADOWNET_MAX_FEE_MUTEZ),
      maxBurnMutez: Number(process.env.SHADOWNET_MAX_BURN_MUTEZ)
    }, process.env.SHADOWNET_LIVE_TRANSFER, fixture.address)
    const plan = live || transferPlan.parse({
      source: fixture.address, recipient: deriveAddress(bs58check.encode(Uint8Array.from([
        13, 15, 37, 217, ...nacl.sign.keyPair().publicKey
      ]))), amountMutez: 1000, maxFeeMutez: 10000, maxBurnMutez: 100000
    })
    evidence.plan = plan
    const account = live ? await credentials(z.string().parse(process.env.TEMPLE_SOURCE_ROOT), plan) : fixture
    const stateDir = control ? info.outputPath('journal') : path.join(homedir(), '.tezos-wallet-e2e', 'shadownet')
    const journal = await openTransferJournal(stateDir, plan.source)
    const previous = await journal.read().catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (previous) throw new Error('Source has an existing journal; reconcile it before any reuse')
    const chain = control ? sandboxChain : shadownet
    if (control) sandbox = await startTezbox()
    const proof = sandbox ? { providers: [{ rpc: sandbox.upstream }, { rpc: sandbox.upstream }], control: true }
      : await proveShadownet({ primaryRpc: shadownet.primaryRpc, observerRpc: shadownet.observerRpc })
    evidence.rpc = 'verified'
    evidence.proof = proof
    const primary = (request: string) => readRpc(proof.providers[0].rpc, request)
    const observer = (request: string) => readRpc(proof.providers[1].rpc, request)
    const level = async () => z.object({ level: z.number().int() }).parse(await primary('/chains/main/blocks/head/header')).level
    const recipientBalance = () => primary('/chains/main/blocks/head/context/contracts/' + plan.recipient + '/balance')
    expect(await recipientBalance(), 'Recipient must be fresh').toBe('0')
    const cost = z.object({ cost_per_byte: z.string().regex(/^\d+$/) })
      .parse(await primary('/chains/main/blocks/head/context/constants'))
    if (sandbox) await sandbox.fund(fixture.address)
    await expect.poll(async () => BigInt(z.string().parse(await primary('/chains/main/blocks/head/context/contracts/' + plan.source + '/balance'))),
      { message: 'Dedicated transfer source must already have enough funds', timeout: 20_000 })
      .toBeGreaterThanOrEqual(BigInt(plan.amountMutez + plan.maxFeeMutez + plan.maxBurnMutez))
    let reservation: Awaited<ReturnType<typeof journal.reserve>> | undefined
    const injection = createOneShotInjection({
      plan, publicKey: account.publicKey, costPerByte: BigInt(cost.cost_per_byte),
      async recordHash(hash) {
        if (!reservation) throw new Error('No journal reservation')
        await reservation.recordHash(hash)
        evidence.hash = hash
      }
    })
    const proxy = gateway = await startReadOnlyGateway(proof, fetch, injection)
    const running = browser = await launchTemple(profile)
    evidence.browserVersion = running.browser()?.version()
    try { await onboard(running, account.mnemonic) }
    catch { throw new Error('Temple credential import failed; capture was disabled') }
    await running.tracing.start({ screenshots: true, snapshots: true, sources: false })
    tracing = true
    const worker = running.serviceWorkers()[0]
    if (!worker) throw new Error('Temple extension worker is missing')
    const extensionOrigin = 'chrome-extension://' + new URL(worker.url()).hostname
    health = observeSandboxHealth(running, appOrigin, extensionOrigin, 'post-onboarding', proxy.origin)
    const app = await running.newPage()
    const parameters = new URLSearchParams({
      picker: 'custom', extensionId: new URL(worker.url()).hostname, rpc: proxy.origin, mode: control ? 'control' : 'live',
      ...Object.fromEntries(Object.entries(plan).map(([key, value]) => [key, String(value)]))
    })
    await app.goto(appOrigin + '/shadownet.html?' + parameters)
    const observeChain = (client: 'dapp' | 'temple', origin: string) => running.waitForEvent('response', {
      predicate: response => response.url() === proxy.endpoints[client] + '/chains/main/chain_id' &&
        requestOrigin(response.request()) === origin
    }).then(async response => {
      expect(response.status()).toBe(200)
      expect(await response.json()).toBe(chain.id)
      return { client, origin, chain: chain.id }
    })
    const chainObserved = Promise.all([observeChain('dapp', appOrigin), observeChain('temple', extensionOrigin)])
      .then(observed => { evidence.observed = observed })
    void chainObserved.catch(() => {})
    const popup = () => running.waitForEvent('page', { predicate: page => page.url().startsWith(extensionOrigin + '/confirm.html') })
    let driveError: unknown
    try {
      const result = await driveBoundedTransfer(app, {
        approvePermission: (trigger, attach) => traceStep(running, 'Approve custom chain permission', async () => {
          const [prompt] = await Promise.all([popup(), trigger().then(attach)])
          await expect(prompt.locator('body')).toContainText('Temple Shadownet preflight', { timeout: 30_000 })
          await Promise.all([prompt.waitForEvent('close'), prompt.getByTestId('ConfirmPage/ConnectAction/ConnectButton').click()])
        }),
        approveTransfer: (trigger, beforeApproval) => traceStep(running, 'Approve exactly one bounded transfer', async () => {
          const [prompt] = await Promise.all([popup(), trigger()])
          const approve = prompt.getByTestId('ConfirmPage/ConfirmOperationsAction/ConfirmButton')
          await expect(approve).toBeEnabled({ timeout: 30_000 })
          await beforeApproval()
          await Promise.all([prompt.waitForEvent('close'), approve.click()])
        })
      }, { address: plan.source, network: { type: 'custom', name: 'Bounded transfer', rpcUrl: proxy.endpoints.temple } },
      chainObserved, async () => {
        for (const [read, expected] of [[primary, chain], [observer, chain]] as const) {
          if (await read('/chains/main/chain_id') !== expected.id || await read('/chains/main/blocks/0/hash') !== expected.genesis) {
            throw new Error('Chain changed before approval')
          }
        }
        expect(await recipientBalance(), 'Recipient is still fresh before approval').toBe('0')
        reservation = await journal.reserve(plan, account.publicKey, await level() + 1)
        evidence.transfer = 'uncertain'
        injection.arm()
      })
      expect(result).toMatchObject({ operation: 'transfer', status: 'passed', hash: evidence.hash })
    } catch (error) { driveError = error }
    if (reservation) {
      const entry = await journal.read()
      if (entry.hash) {
        const hash = entry.hash
        try {
          let receipt: Awaited<ReturnType<typeof findConfirmedTransfer>>
          await expect.poll(async () => {
            receipt = await findConfirmedTransfer(primary, observer, hash, entry.firstLevel, plan, account.publicKey)
            return receipt?.hash
          }, { timeout: 60_000, intervals: [1_000, 3_000, 5_000] }).toBe(hash)
          evidence.confirmation = receipt
          evidence.transfer = 'applied'
          await journal.confirm(entry)
        } catch (error) { receiptFailure = error }
      }
    }
    if (driveError) throw driveError
    if (receiptFailure) throw receiptFailure
    expect(evidence.transfer).toBe('applied')
    expect(proxy.calls.filter(call => call.path === '/injection/operation')).toEqual([
      { client: 'temple', method: 'POST', path: '/injection/operation', status: 200, kind: 'rpc' }
    ])
    evidence.workflow = 'passed'
  } catch (error) {
    if (browser && tracing) await captureFailure(browser, appOrigin, info)
    throw error
  } finally {
    try {
      evidence.health = health?.() ?? null
      evidence.gateway = gateway?.calls
      await writeFile(info.outputPath('bounded-transfer.json'), JSON.stringify(evidence, null, 2) + '\n')
      if (browser && tracing) await browser.tracing.stop({ path: info.outputPath('trace.zip') })
    } finally {
      try { await browser?.close() }
      finally {
        try { await gateway?.close() }
        finally { try { await sandbox?.close() } finally { await rm(profile, { recursive: true, force: true }) } }
      }
    }
  }
})
