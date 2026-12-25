import { expect, test } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { InMemorySigner } from '@taquito/signer'
import { z } from 'zod'
import { desktopTezboxNetwork, desktopTezboxRpc, tezboxTlsHost } from '../../lib/desktop-tezbox.ts'
import { desktopWalletLabels, type DesktopWalletName } from '../../lib/desktop-wallets.ts'
import { desktopTezboxReceipt } from '../../scripts/desktop-tezbox-verdict.ts'
import { desktopPins } from '../../scripts/desktop-verdict.ts'
import { sandboxChain } from '../../src/sandbox-chain.ts'
import type { DesktopTezboxApi } from '../../src/desktop-tezbox-ui.ts'
import { desktopAdapter, type DesktopAdapterSession } from '../adapters/desktop-adapter.ts'
import { startTezbox } from '../tezbox.ts'
import { verifyRecipientDelta } from '../tezbox-transfer.ts'
import { startTezboxHttpsProxy } from './https-proxy.ts'
import { createRequestPacer } from './pacing.ts'
import { decodePairingRequest } from './pairing-request.ts'
import { desktopTransport, type PairingRequest } from '../../lib/desktop-transport.ts'
import { createTezboxIndexer } from './tezbox-indexer.ts'

// Registers the Tezbox transfer workflow for one desktop wallet. Each wallet's spec file calls this once.
export function defineDesktopTezboxTransfer(walletName: DesktopWalletName) {
const label = desktopWalletLabels[walletName]
const rpcUrl = desktopTezboxRpc(walletName)
const { rejection } = desktopPins[walletName]
test(label + ' adds the HTTPS Tezbox network and applies one approved Beacon transfer', async ({}, info) => {
  const appOrigin = z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).parse(process.env.WALLET_APP_ORIGIN)
  const runId = z.uuid().parse(process.env.DESKTOP_TEZBOX_RUN_ID)
  const mnemonic = generateMnemonic(wordlist)
  const signer = InMemorySigner.fromMnemonic({ mnemonic, derivationPath: "m/44'/1729'/0'/0'" })
  const address = await signer.publicKeyHash()
  const publicKey = await signer.publicKey()
  const password = 'Wallet-Test-1!' + randomBytes(16).toString('hex')
  const requests: { action: string; requestId: string; responseId: string }[] = []
  const pairings: PairingRequest[] = []
  const evidence: Record<string, unknown> = {
    runId, wallet: walletName, address, publicKey, requests, workflow: 'failed', transport: { kind: desktopTransport, pairings }
  }
  let phase = 'starting chain'
  let chain: Awaited<ReturnType<typeof startTezbox>> | undefined
  let tls: Awaited<ReturnType<typeof startTezboxHttpsProxy>> | undefined
  let session: DesktopAdapterSession | undefined
  const cleanupErrors: string[] = []
  // The workflow's own failure. A cleanup failure is reported next to it and never in its place.
  let failure: string | undefined
  const redact = (message: string) => message.replaceAll(mnemonic, '[redacted]').replaceAll(password, '[redacted]')
  try {
    const tezbox = chain = await startTezbox({ wallet: walletName, runId })
    tls = await startTezboxHttpsProxy(walletName, z.string().parse(process.env.WALLET_PROFILE_ROOT), tezbox.origin,
      createTezboxIndexer(tezbox.rpc, address))
    evidence.httpsProxy = { host: tls.host, address: '127.0.0.1', port: tls.port }
    phase = 'onboard'
    const active = session = await desktopAdapter(walletName).launch({
      logPrefix: info.outputPath('wallet-process'), mnemonic, password, address, tls
    })
    const app = active.appPage
    const wallet = active.walletHandle.page
    evidence.artifact = active.artifact
    evidence.walletRuntimeVersion = active.walletRuntimeVersion
    evidence.consumerBrowserVersion = active.browserVersion
    await active.onboard()
    await tezbox.fund(address)
    const balance = (owner: string) => tezbox.rpc('/chains/main/blocks/head/context/contracts/' + owner + '/balance')
    await expect.poll(() => balance(address), { timeout: 30_000 }).toBe('5000000')

    phase = 'add and select HTTPS network'
    active.log.enter(phase)
    const walletRead = await active.profile.addAndSelectNetwork(wallet, {
      name: desktopTezboxNetwork, rpcUrl,
      tzktApiUrl: 'https://' + tezboxTlsHost + '/indexer', tzktExplorerUrl: 'https://' + tezboxTlsHost + '/explorer'
    })
    evidence.network = { name: desktopTezboxNetwork, rpcUrl, walletRpc: new URL(walletRead).pathname.slice(new URL(rpcUrl).pathname.length) }

    phase = 'permission'
    active.log.enter(phase)
    await app.goto(appOrigin + '/desktop-tezbox.html?wallet=' + walletName + '&rpc=' + encodeURIComponent(tezbox.origin))
    await app.waitForFunction(() => window.dappApi?.page === 'desktop-tezbox')
    const state = () => app.evaluate(() => window.dappApi?.page === 'desktop-tezbox' ? window.dappApi.getState() : null)
    const invoke = (action: DesktopTezboxApi['actions'][number]) => app.evaluate(action => {
      if (window.dappApi?.page !== 'desktop-tezbox') throw new Error('Desktop Tezbox API unavailable')
      void window.dappApi.invoke(action)
    }, action)
    const pacer = createRequestPacer()
    const permissionDialog = active.profile.permissionDialog(wallet)
    const pane = active.profile.operationDialog(wallet)
    const injections = () => tezbox.calls.filter(call => call.path === '/injection/operation')
    async function freshDialog(action: string, dialog: typeof pane) {
      await expect(dialog).toBeVisible({ timeout: 60_000 })
      await expect.poll(async () => {
        const result = (await state())?.result
        return result?.action === action && result.status === 'pending' && !!result.requestId &&
          !requests.some(request => request.requestId === result.requestId)
      }).toBe(true)
    }
    async function completed(action: string, status: 'passed' | 'rejected') {
      await expect.poll(async () => (await state())?.result, { timeout: 35_000 }).toMatchObject({ action, status })
      const result = (await state())?.result
      if (!result?.requestId || result.requestId !== result.responseId || requests.some(request => request.requestId === result.requestId)) {
        throw new Error('Missing, mismatched, or stale Beacon request for ' + action)
      }
      requests.push({ action, requestId: result.requestId, responseId: result.responseId })
      pacer.completed()
      return result
    }
    await expect(permissionDialog).toBeHidden()
    await invoke('permission')
    await expect.poll(async () => {
      const current = await state()
      if (current?.result?.status === 'rejected') throw new Error(current.result.error.message)
      return current?.p2pPairing?.ready
    }, { timeout: 60_000 }).toBe(true)
    const descriptor = (await state())?.p2pPairing?.descriptor
    if (!descriptor) throw new Error('Public P2P pairing payload is absent')
    pairings.push(decodePairingRequest(descriptor))
    await active.pair(descriptor)
    await active.approve('permission', {
      expectedText: label + ' Tezbox test',
      awaitDialog: dialog => freshDialog('permission', dialog)
    })
    const permission = await completed('permission', 'passed')
    expect(permission).toMatchObject({
      value: { address, publicKey, network: { type: 'custom', name: desktopTezboxNetwork, rpcUrl }, scopes: ['operation_request'] }
    })
    evidence.permission = permission

    phase = 'reject transfer'
    active.log.enter(phase)
    await expect(pane).toBeHidden()
    const rejectionBalance = await balance(sandboxChain.recipient)
    await invoke('reject-transfer')
    await freshDialog('reject-transfer', pane)
    await active.profile.dismiss(pane)
    expect(await completed('reject-transfer', 'rejected')).toMatchObject({ error: { code: rejection.operation.errorCode } })
    expect(injections()).toEqual([])
    expect(await balance(sandboxChain.recipient)).toBe(rejectionBalance)
    evidence.rejection = { code: rejection.operation.errorCode, injectionAttempts: 0, recipientBalance: rejectionBalance }

    phase = 'approve transfer'
    active.log.enter(phase)
    await expect(pane).toBeHidden()
    await setTimeout(pacer.waitMs())
    const head = async () => z.object({ level: z.number().int() }).parse(await tezbox.rpc('/chains/main/blocks/head/header')).level
    let level = await head()
    await invoke('transfer')
    await freshDialog('transfer', pane)
    expect(injections()).toEqual([])
    const approve = await active.profile.unlockOperation(pane, password).catch(() => { throw new Error(label + ' password entry failed') })
    tezbox.allowWalletInjection()
    await approve.click()
    const operation = await completed('transfer', 'passed')
    const hash = z.string().parse(operation.status === 'passed' ? operation.value : undefined)

    phase = 'verify applied operation'
    active.log.enter(phase)
    let receipt: z.infer<typeof desktopTezboxReceipt> | undefined
    await expect.poll(async () => {
      const current = await head()
      for (; level <= current; level++) {
        const groups = z.array(z.object({ hash: z.string() }).passthrough()).parse(await tezbox.rpc('/chains/main/blocks/' + level + '/operations/3'))
        const match = groups.find(group => group.hash === hash)
        if (match) { receipt = desktopTezboxReceipt.parse(match); return receipt.hash }
      }
    }, { timeout: 35_000 }).toBe(hash)
    if (!receipt) throw new Error(label + ' transfer missing from Tezbox')
    expect(receipt.contents).toMatchObject([
      { kind: 'reveal', source: address, public_key: publicKey },
      { kind: 'transaction', source: address, destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez) }
    ])
    const balances = await verifyRecipientDelta(tezbox.rpc, level)
    expect(injections()).toEqual([{ client: walletName, method: 'POST', path: '/injection/operation', status: 200 }])
    evidence.transfer = { hash, level, receipt, ...balances }
    evidence.workflow = 'passed'
  } catch (error) {
    failure = phase + ': ' + redact(String(error))
    throw new Error(failure)
  } finally {
    for (const close of [() => session?.close(), () => tls?.close(), () => chain?.close()]) {
      try { await close() } catch (error) { cleanupErrors.push(redact(String(error))) }
    }
    Object.assign(evidence, {
      phase, ...(failure ? { error: failure } : {}), cleanupErrors,
      health: session?.health(), walletEndpoints: session?.walletEndpoints(), rpc: chain?.calls
    })
    const file = info.outputPath('measurement.json')
    await writeFile(file, redact(JSON.stringify(evidence, null, 2)))
    const scan = spawnSync('python3', ['scripts/desktop-evidence-scan.py', info.outputDir], {
      input: JSON.stringify([mnemonic, password]), encoding: 'utf8', timeout: 30_000
    })
    if (scan.status !== 0) {
      await rm(file, { force: true })
      throw new Error(label + ' Tezbox evidence secret scan failed')
    }
    evidence.secretScan = { status: 'passed' }
    await writeFile(file, redact(JSON.stringify(evidence, null, 2)))
    if (cleanupErrors.length) throw new Error([...(failure ? [failure] : []), ...cleanupErrors.map(error => 'cleanup: ' + error)].join('; '))
  }
})
}
