import { expect, test } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { InMemorySigner } from '@taquito/signer'
import { z } from 'zod'
import { tezboxTlsHost, tezboxTlsPort, umamiTezboxNetwork, umamiTezboxRpc } from '../../lib/umami-tezbox.ts'
import { umamiTezboxReceipt } from '../../scripts/umami-tezbox-verdict.ts'
import { sandboxChain } from '../../src/sandbox-chain.ts'
import type { UmamiTezboxApi } from '../../src/umami-tezbox-ui.ts'
import { umamiAdapter, umamiDialog, type UmamiAdapterSession } from '../adapters/umami-adapter.ts'
import { startTezbox } from '../tezbox.ts'
import { verifyRecipientDelta } from '../tezbox-transfer.ts'
import { startUmamiHttpsProxy } from './https-proxy.ts'
import { createRequestPacer } from './pacing.ts'
import { createUmamiTezboxIndexer } from './tezbox-indexer.ts'

test('Umami adds the HTTPS Tezbox network and applies one approved Beacon transfer', async ({}, info) => {
  const appOrigin = z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).parse(process.env.WALLET_APP_ORIGIN)
  const runId = z.uuid().parse(process.env.UMAMI_TEZBOX_RUN_ID)
  const fork = process.env.UMAMI_DISTRIBUTION === 'forked-linux-deb'
  const mnemonic = generateMnemonic(wordlist)
  const signer = InMemorySigner.fromMnemonic({ mnemonic, derivationPath: "m/44'/1729'/0'/0'" })
  const address = await signer.publicKeyHash()
  const publicKey = await signer.publicKey()
  const password = 'Umami-Test-1!' + randomBytes(16).toString('hex')
  const requests: { action: string; requestId: string; responseId: string }[] = []
  const evidence: Record<string, unknown> = {
    runId, address, publicKey, requests, workflow: 'failed',
    ...(fork ? { distribution: 'forked-linux-deb', qualifiesPublished: false } : {})
  }
  let phase = 'starting chain'
  let chain: Awaited<ReturnType<typeof startTezbox>> | undefined
  let tls: Awaited<ReturnType<typeof startUmamiHttpsProxy>> | undefined
  let session: UmamiAdapterSession | undefined
  const cleanupErrors: string[] = []
  const redact = (message: string) => message.replaceAll(mnemonic, '[redacted]').replaceAll(password, '[redacted]')
  try {
    const tezbox = chain = await startTezbox({ wallet: 'umami', runId })
    tls = await startUmamiHttpsProxy(z.string().parse(process.env.WALLET_PROFILE_ROOT), tezbox.origin,
      tezboxTlsPort, createUmamiTezboxIndexer(tezbox.rpc, address))
    phase = 'onboard'
    const active = session = await umamiAdapter.launch({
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
    await wallet.getByText('Settings', { exact: true }).click()
    await wallet.getByText('Network Settings', { exact: true }).click()
    await wallet.getByRole('button', { name: 'Add Network', exact: true }).click()
    const dialog = wallet.getByRole('dialog').filter({ has: wallet.getByPlaceholder('mainnet', { exact: true }) })
    await dialog.getByPlaceholder('mainnet', { exact: true }).fill(umamiTezboxNetwork)
    await dialog.getByPlaceholder('https://prod.tcinfra.net/rpc/mainnet', { exact: true }).fill(umamiTezboxRpc)
    await dialog.getByRole('textbox', { name: 'Tzkt API URL', exact: true }).fill('https://' + tezboxTlsHost + '/indexer')
    const explorer = dialog.getByRole('textbox', { name: 'Tzkt Explorer URL', exact: true })
    await explorer.fill('https://' + tezboxTlsHost + '/explorer')
    await explorer.press('Tab')
    await dialog.getByRole('button', { name: 'Add network', exact: true }).click()
    const row = wallet.getByTestId('network-' + umamiTezboxNetwork)
    await expect(row).toContainText(umamiTezboxRpc)
    const [walletResponse] = await Promise.all([
      wallet.waitForResponse(response => response.url().startsWith(umamiTezboxRpc + '/chains/main/') &&
        response.request().method() === 'GET' && response.ok()),
      row.getByText(umamiTezboxNetwork, { exact: true }).click()
    ])
    await expect(row.getByRole('radio', { name: new RegExp('^' + umamiTezboxNetwork + '\\b') })).toBeChecked()
    evidence.network = { name: umamiTezboxNetwork, rpcUrl: umamiTezboxRpc, walletRpc: new URL(walletResponse.url()).pathname.slice('/umami'.length) }
    await wallet.getByTestId('close-drawer-button').click()

    phase = 'permission'
    active.log.enter(phase)
    await app.goto(appOrigin + '/umami-tezbox.html?rpc=' + encodeURIComponent(tezbox.origin))
    await app.waitForFunction(() => window.dappApi?.page === 'umami-tezbox')
    const state = () => app.evaluate(() => window.dappApi?.page === 'umami-tezbox' ? window.dappApi.getState() : null)
    const invoke = (action: UmamiTezboxApi['actions'][number]) => app.evaluate(action => {
      if (window.dappApi?.page !== 'umami-tezbox') throw new Error('Umami Tezbox API unavailable')
      void window.dappApi.invoke(action)
    }, action)
    const pacer = createRequestPacer()
    const permissionDialog = umamiDialog(wallet, 'Permission Request')
    const pane = wallet.getByRole('dialog').filter({
      has: wallet.getByRole('heading', { name: 'Confirm Transaction', exact: true })
    })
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
    await active.pair(descriptor)
    await active.approve('permission', {
      expectedText: 'Umami Tezbox test',
      awaitDialog: dialog => freshDialog('permission', dialog)
    })
    const permission = await completed('permission', 'passed')
    expect(permission).toMatchObject({
      value: { address, publicKey, network: { type: 'custom', name: umamiTezboxNetwork, rpcUrl: umamiTezboxRpc }, scopes: ['operation_request'] }
    })
    evidence.permission = permission

    phase = 'reject transfer'
    active.log.enter(phase)
    await expect(pane).toBeHidden()
    const rejectionBalance = await balance(sandboxChain.recipient)
    await invoke('reject-transfer')
    await freshDialog('reject-transfer', pane)
    await pane.getByRole('button', { name: 'Close', exact: true }).click()
    expect(await completed('reject-transfer', 'rejected')).toMatchObject({ error: { code: 'ABORTED_ERROR' } })
    expect(injections()).toEqual([])
    expect(await balance(sandboxChain.recipient)).toBe(rejectionBalance)
    evidence.rejection = { code: 'ABORTED_ERROR', injectionAttempts: 0, recipientBalance: rejectionBalance }

    phase = 'approve transfer'
    active.log.enter(phase)
    await expect(pane).toBeHidden()
    await setTimeout(pacer.waitMs())
    const head = async () => z.object({ level: z.number().int() }).parse(await tezbox.rpc('/chains/main/blocks/head/header')).level
    let level = await head()
    await invoke('transfer')
    await freshDialog('transfer', pane)
    expect(injections()).toEqual([])
    await pane.getByTestId('password').fill(password).catch(() => { throw new Error('Umami password entry failed') })
    await pane.getByTestId('password').press('Tab')
    const approve = pane.getByRole('button', { name: 'Confirm Transaction', exact: true })
    await expect(approve).toBeEnabled()
    tezbox.allowWalletInjection()
    await approve.click()
    const operation = await completed('transfer', 'passed')
    const hash = z.string().parse(operation.status === 'passed' ? operation.value : undefined)

    phase = 'verify applied operation'
    active.log.enter(phase)
    let receipt: z.infer<typeof umamiTezboxReceipt> | undefined
    await expect.poll(async () => {
      const current = await head()
      for (; level <= current; level++) {
        const groups = z.array(z.object({ hash: z.string() }).passthrough()).parse(await tezbox.rpc('/chains/main/blocks/' + level + '/operations/3'))
        const match = groups.find(group => group.hash === hash)
        if (match) { receipt = umamiTezboxReceipt.parse(match); return receipt.hash }
      }
    }, { timeout: 35_000 }).toBe(hash)
    if (!receipt) throw new Error('Umami transfer missing from Tezbox')
    expect(receipt.contents).toMatchObject([
      { kind: 'reveal', source: address, public_key: publicKey },
      { kind: 'transaction', source: address, destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez) }
    ])
    const balances = await verifyRecipientDelta(tezbox.rpc, level)
    expect(injections()).toEqual([{ client: 'umami', method: 'POST', path: '/injection/operation', status: 200 }])
    evidence.transfer = { hash, level, receipt, ...balances }
    evidence.workflow = 'passed'
  } catch (error) {
    throw new Error(phase + ': ' + redact(String(error)))
  } finally {
    for (const close of [() => session?.close(), () => tls?.close(), () => chain?.close()]) {
      try { await close() } catch (error) { cleanupErrors.push(redact(String(error))) }
    }
    Object.assign(evidence, { phase, cleanupErrors, health: session?.health(), walletEndpoints: session?.walletEndpoints(), rpc: chain?.calls })
    const file = info.outputPath('measurement.json')
    await writeFile(file, redact(JSON.stringify(evidence, null, 2)))
    const scan = spawnSync('python3', ['scripts/umami-evidence-scan.py', info.outputDir], {
      input: JSON.stringify([mnemonic, password]), encoding: 'utf8', timeout: 30_000
    })
    if (scan.status !== 0) {
      await rm(file, { force: true })
      throw new Error('Umami Tezbox evidence secret scan failed')
    }
    evidence.secretScan = { status: 'passed' }
    await writeFile(file, redact(JSON.stringify(evidence, null, 2)))
    if (cleanupErrors.length) throw new Error(cleanupErrors.join('; '))
  }
})
