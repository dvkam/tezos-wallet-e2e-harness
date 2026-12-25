import { chromium, expect, test, type BrowserContext } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import path from 'node:path'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { InMemorySigner } from '@taquito/signer'
import { z } from 'zod'
import { kukaiTezboxKind, kukaiTezboxOrigin, kukaiTezboxRpc } from '../lib/kukai-tezbox.mjs'
import { sandboxChain } from '../src/sandbox-chain'
import type { KukaiTezboxApi } from '../src/kukai-tezbox-ui'
import { onboard } from './kukai-onboard'
import { observeSandboxHealth, requestOrigin } from './sandbox-health'
import { startTezbox } from './tezbox'
import { verifyRecipientDelta } from './tezbox-transfer'
import { createRequestPacer } from './desktop/pacing'

const receipt = z.object({
  hash: z.string(),
  contents: z.array(z.object({
    kind: z.string(), source: z.string(), public_key: z.string().optional(),
    destination: z.string().optional(), amount: z.string().optional(),
    metadata: z.object({ operation_result: z.object({ status: z.literal('applied') }) })
  }))
})

test('Kukai Tezbox variant rejects once and applies one exact transfer', async ({}, info) => {
  const loopback = z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/)
  const appOrigin = loopback.parse(process.env.WALLET_APP_ORIGIN)
  const walletOrigin = loopback.parse(process.env.KUKAI_WALLET_ORIGIN)
  const runId = z.string().uuid().parse(process.env.KUKAI_TEZBOX_RUN_ID)
  const mnemonic = generateMnemonic(wordlist)
  const signer = InMemorySigner.fromMnemonic({ mnemonic, derivationPath: "m/44'/1729'/0'/0'" })
  const address = await signer.publicKeyHash()
  const publicKey = await signer.publicKey()
  const password = 'Kukai-Test-1!' + randomBytes(12).toString('hex')
  const profile = await mkdtemp(path.join(z.string().parse(process.env.WALLET_PROFILE_ROOT), 'kukai-'))
  let context: BrowserContext | undefined
  let sandbox: Awaited<ReturnType<typeof startTezbox>> | undefined
  let health: ReturnType<typeof observeSandboxHealth> | undefined
  let tracing = false
  const proofs: { action: string; client: string; path: string; value: unknown }[] = []
  const evidence: Record<string, unknown> = { distribution: kukaiTezboxKind, qualifiesPinned: false, runId, address, proofs, workflow: 'failed' }
  let phase = 'starting chain'
  try {
    const tezbox = sandbox = await startTezbox({ wallet: 'kukai', runId, port: Number(new URL(kukaiTezboxOrigin).port) })
    expect(tezbox.origin).toBe(kukaiTezboxOrigin)
    evidence.chain = { image: tezbox.image, id: sandboxChain.id, genesis: sandboxChain.genesis }
    const browser = context = await chromium.launchPersistentContext(profile, { headless: false, channel: 'chromium' })
    evidence.browserVersion = browser.browser()?.version()
    health = observeSandboxHealth(browser, appOrigin, walletOrigin, 'Tezbox variant', tezbox.origin)
    const wallet = await browser.newPage()
    phase = 'onboarding'
    await onboard(wallet, password, walletOrigin, { mnemonic, address })
    phase = 'funding'
    await tezbox.fund(address)
    await expect.poll(() => tezbox.rpc('/chains/main/blocks/head/context/contracts/' + address + '/balance'),
      { timeout: 30_000 }).toBe('5000000')

    const app = await browser.newPage()
    const pacer = createRequestPacer()
    await browser.tracing.start({ screenshots: true, snapshots: true, sources: false })
    tracing = true
    await app.goto(appOrigin + '/kukai-tezbox.html')
    await app.waitForFunction(() => window.dappApi?.page === 'kukai-tezbox')
    const state = () => app.evaluate(() => window.dappApi?.getState())
    const invoke = (action: KukaiTezboxApi['actions'][number]) => app.evaluate(action => {
      if (window.dappApi?.page !== 'kukai-tezbox') throw new Error('Kukai Tezbox API unavailable')
      void window.dappApi.invoke(action)
    }, action)
    const injections = () => tezbox.calls.filter(call => call.path === '/injection/operation')
    const head = async () => z.object({ level: z.number().int() }).parse(await tezbox.rpc('/chains/main/blocks/head/header')).level
    function prove(action: string) {
      return Promise.all(([['dapp', appOrigin, tezbox.origin + '/dapp'], ['kukai', walletOrigin, kukaiTezboxRpc]] as const)
        .flatMap(([client, origin, rpc]) => ([
          ['/chains/main/chain_id', sandboxChain.id], ['/chains/main/blocks/0/hash', sandboxChain.genesis]
        ] as const).map(async ([path, value]) => {
          const response = await browser.waitForEvent('response', { timeout: 60_000, predicate: response =>
            response.url() === rpc + path && response.request().method() === 'GET' && requestOrigin(response.request()) === origin
          })
          expect(response.status()).toBe(200)
          expect(await response.json()).toBe(value)
          proofs.push({ action, client, path, value })
        })))
    }
    phase = 'permission'
    const permission = wallet.locator('app-permission-request .kukai-modal')
    await Promise.all([prove('permission'), (async () => {
      await invoke('permission')
      await expect.poll(async () => (await state())?.p2pPairing?.ready, { timeout: 45_000 }).toBe(true)
      const pairing = (await state())?.p2pPairing?.descriptor ?? ''
      expect(pairing.length).toBeGreaterThan(50)
      await wallet.goto(walletOrigin + '/?type=tzip10&data=' + encodeURIComponent(pairing))
      await expect(permission).toContainText('Kukai Tezbox variant test', { timeout: 60_000 })
      await expect(permission).toContainText(address.slice(0, 5))
    })()])
    expect(injections()).toEqual([])
    await permission.getByRole('button', { name: 'Connect', exact: true }).click()
    await expect.poll(async () => (await state())?.result, { timeout: 35_000 }).toEqual({
      action: 'permission', status: 'passed', value: {
        address, publicKey, network: { type: 'custom', name: sandboxChain.name, rpcUrl: kukaiTezboxRpc },
        scopes: ['operation_request']
      }
    })
    pacer.completed()

    const confirmation = wallet.locator('app-confirm-send .kukai-modal')
    const recipientPath = '/chains/main/blocks/head/context/contracts/' + sandboxChain.recipient + '/balance'
    phase = 'reject transfer'
    const rejectionBalance = await tezbox.rpc(recipientPath)
    await Promise.all([prove('reject-transfer'), (async () => {
      await invoke('reject-transfer')
      await expect(confirmation).toBeVisible({ timeout: 60_000 })
    })()])
    await confirmation.locator('.close').click()
    await expect.poll(async () => (await state())?.result, { timeout: 35_000 }).toMatchObject({
      action: 'reject-transfer', status: 'rejected', error: { code: 'ABORTED_ERROR' }
    })
    pacer.completed()
    expect(injections()).toEqual([])
    expect(await tezbox.rpc(recipientPath)).toBe(rejectionBalance)
    evidence.rejection = { code: 'ABORTED_ERROR', injectionAttempts: 0, recipientBalance: rejectionBalance }

    phase = 'clear rejected wallet request'
    await expect(wallet.locator('app-operations')).toHaveCount(0)
    const waitMs = pacer.waitMs()
    if (waitMs > 0) await setTimeout(waitMs)
    phase = 'approve transfer'
    let level = await head()
    await Promise.all([prove('transfer'), (async () => {
      await invoke('transfer')
      await expect(confirmation).toBeVisible({ timeout: 60_000 })
    })()])
    expect(injections()).toEqual([])
    await browser.tracing.stop({ path: info.outputPath('trace-before-unlock.zip') })
    tracing = false
    await confirmation.getByPlaceholder('Password', { exact: true }).fill(password)
    const approve = confirmation.getByRole('button', { name: 'Confirm', exact: true })
    await expect(approve).toBeEnabled()
    const [injection] = await Promise.all([browser.waitForEvent('response', {
      timeout: 40_000, predicate: response => response.url().split('?')[0] === kukaiTezboxRpc + '/injection/operation' &&
        response.request().method() === 'POST' && requestOrigin(response.request()) === walletOrigin
    }), (async () => {
      tezbox.allowWalletInjection(walletOrigin)
      await approve.click()
    })()])
    expect(injection.status()).toBe(200)
    const hash = z.string().parse(await injection.json())
    await expect.poll(async () => (await state())?.result, { timeout: 35_000 }).toEqual({ action: 'transfer', status: 'passed', value: hash })
    phase = 'verify applied operation'
    let included: z.infer<typeof receipt> | undefined
    await expect.poll(async () => {
      const current = await head()
      for (; level <= current; level++) {
        const groups = z.array(z.object({ hash: z.string() }).passthrough()).parse(await tezbox.rpc('/chains/main/blocks/' + level + '/operations/3'))
        const match = groups.find(group => group.hash === hash)
        if (match) { included = receipt.parse(match); return included.hash }
      }
    }, { timeout: 35_000 }).toBe(hash)
    if (!included) throw new Error('Kukai transfer missing from Tezbox')
    expect(included.contents).toMatchObject([
      { kind: 'reveal', source: address, public_key: publicKey },
      { kind: 'transaction', source: address, destination: sandboxChain.recipient, amount: String(sandboxChain.amountMutez) }
    ])
    const balances = await verifyRecipientDelta(tezbox.rpc, level)
    expect(injections()).toEqual([{ client: 'kukai', method: 'POST', path: '/injection/operation', status: 200 }])
    evidence.transfer = { hash, level, receipt: included, ...balances }
    evidence.workflow = 'passed'
  } catch (error) {
    throw new Error(phase + ': ' + String(error).replaceAll(password, '[redacted]').replaceAll(mnemonic, '[seed omitted]'))
  } finally {
    try {
      if (tracing) await context?.tracing.stop({ path: info.outputPath('trace-before-unlock.zip') })
    } finally {
      try { await context?.close() }
      finally {
        try { await sandbox?.close() }
        finally { await rm(profile, { recursive: true, force: true }) }
      }
    }
    evidence.health = health?.()
    evidence.rpc = sandbox?.calls
    evidence.phase = phase
    const filename = info.outputPath('measurement.json')
    await writeFile(filename, JSON.stringify(evidence, null, 2))
    const scan = spawnSync('python3', ['scripts/scan-wallet-evidence.py', info.outputDir], {
      input: JSON.stringify([password, mnemonic]), encoding: 'utf8'
    })
    evidence.secretScan = { status: scan.status === 0 ? 'passed' : 'failed' }
    if (scan.status !== 0) {
      await rm(filename, { force: true })
      throw new Error('Kukai Tezbox evidence secret scan failed')
    }
    await writeFile(filename, JSON.stringify(evidence, null, 2))
  }
})
