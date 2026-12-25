import { chromium, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { attachPageHealth } from '../sandbox-health.ts'
import { createAttemptLog } from '../umami/attempt-log.ts'
import { launchUmami, onboardUmami } from '../umami/driver.ts'
import { umamiSteps } from '../../scripts/umami-verdict.ts'
import type { WalletAction, WalletActionOptions, WalletAdapter, WalletAdapterSession } from '../wallet-adapter.ts'

export type UmamiLaunchOptions = {
  logPrefix: string
  mnemonic: string
  password: string
  address: string
  scope?: string
  tls?: Parameters<typeof launchUmami>[1]
}

export type UmamiActionOptions = WalletActionOptions & {
  awaitDialog?: (dialog: Locator) => Promise<void>
  onDialogVisible?: (dialog: Locator) => Promise<void>
}

export interface UmamiAdapterSession extends WalletAdapterSession {
  readonly walletHandle: Awaited<ReturnType<typeof launchUmami>>
  readonly browser: Browser
  readonly consumerContext: BrowserContext
  readonly appPage: Page
  readonly log: ReturnType<typeof createAttemptLog>
  pair(descriptor: string): Promise<void>
  walletEndpoints(): string[]
  approve(action: WalletAction, options?: UmamiActionOptions): Promise<void>
  reject(action: WalletAction, options?: UmamiActionOptions): Promise<void>
}

// Maroni names the requesting dApp in the dialog body, Umami in the title.
export const umamiSignRequester = /Umami lifecycle test asks you to sign this payload|Umami lifecycle test\/dApp Pairing Request/

export function umamiDialog(page: Page, title: string | RegExp) {
  return page.getByRole('dialog').filter({ has: page.getByText(title, { exact: true }) })
}

export const umamiAdapter: WalletAdapter<UmamiLaunchOptions, UmamiAdapterSession> = {
  name: 'umami',
  steps: umamiSteps,
  async launch({ logPrefix, mnemonic, password, address, scope = 'after-CDP-attachment-including-onboarding', tls }) {
    const log = createAttemptLog()
    const externalEndpoints = new Set<string>()
    const walletEndpoints = new Set<string>()
    const walletHandle = await launchUmami(logPrefix, tls)
    log.enter('consumer-startup')
    const browser = await chromium.launch({ headless: false })
    const consumerContext = await browser.newContext()
    const appPage = await consumerContext.newPage()
    const redact = (text: string) => walletHandle.redact(text)
    attachPageHealth(appPage, detail => log.record('consumer', detail), {
      redact,
      onExternalEndpoint: endpoint => externalEndpoints.add(endpoint)
    })
    attachPageHealth(walletHandle.page, detail => log.record('wallet', detail), {
      redact,
      onExternalEndpoint: endpoint => { walletEndpoints.add(endpoint); externalEndpoints.add(endpoint) }
    })
    walletHandle.protect(mnemonic, password)

    async function handle(action: WalletAction, approve: boolean, options?: UmamiActionOptions) {
      const dialog = umamiDialog(walletHandle.page, action === 'permission' ? 'Permission Request' : /Sign Payload Request|\/dApp Pairing Request$/)
      await options?.awaitDialog?.(dialog)
      await options?.onDialogVisible?.(dialog)
      if (action === 'permission') {
        await expect(dialog).toContainText(options?.expectedText ?? 'Umami lifecycle test')
        if (approve) {
          await dialog.getByRole('textbox', { name: /^(?:address|Select Account)$/ }).fill(address)
          await expect(dialog.getByTestId('selected-address-tile-' + address)).toBeVisible()
          await dialog.getByRole('button', { name: 'Allow', exact: true }).click()
        } else {
          await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        }
        return
      }
      await expect(dialog).toContainText(options?.expectedText ?? umamiSignRequester)
      if (approve) {
        await options?.onBeforeUnlock?.()
        try {
          await dialog.getByLabel('Password', { exact: true }).fill(password)
        } catch {
          throw new Error('Umami signing password fill failed; capture was disabled')
        }
        try {
          await dialog.getByRole('button', { name: 'Sign', exact: true }).click()
        } catch {
          throw new Error('Umami signing Sign click failed; capture was disabled')
        }
        try {
          await expect(dialog).toBeHidden()
        } catch {
          throw new Error('Umami signing dialog did not close; capture was disabled')
        }
        await options?.onAfterUnlock?.()
      } else {
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      }
    }

    return {
      wallet: 'umami',
      walletHandle,
      browser,
      consumerContext,
      appPage,
      log,
      artifact: walletHandle.artifact,
      walletRuntimeVersion: walletHandle.version,
      browserVersion: browser.version(),
      async onboard() {
        log.enter('onboarding')
        await onboardUmami(walletHandle.page, mnemonic, password)
      },
      async pair(descriptor: string) {
        await walletHandle.pair(descriptor)
      },
      approve: (action, options) => handle(action, true, options),
      reject: (action, options) => handle(action, false, options),
      health: () => ({ scope, dapp: log.health('consumer'), wallet: log.health('wallet') }),
      externalEndpoints: () => [...externalEndpoints].sort(),
      walletEndpoints: () => [...walletEndpoints].sort(),
      redact,
      async close() {
        const errors: unknown[] = []
        try { await browser.close() } catch (error) { errors.push(error) }
        try { await walletHandle.close() } catch (error) { errors.push(error) }
        if (errors.length) throw errors[0]
      }
    }
  }
}
