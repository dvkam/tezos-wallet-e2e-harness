import { chromium, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { attachPageHealth } from '../sandbox-health.ts'
import { createAttemptLog } from '../desktop/attempt-log.ts'
import { launchDesktopWallet } from '../desktop/driver.ts'
import { desktopProfile, type DesktopProfile } from '../desktop/profiles.ts'
import { desktopWalletLabels, type DesktopWalletName } from '../../lib/desktop-wallets.ts'
import { desktopSteps } from '../../scripts/desktop-verdict.ts'
import type { WalletAction, WalletActionOptions, WalletAdapter, WalletAdapterSession } from '../wallet-adapter.ts'

export type DesktopLaunchOptions = {
  logPrefix: string
  mnemonic: string
  password: string
  address: string
  scope?: string
  tls?: Parameters<typeof launchDesktopWallet>[2]
}

export type DesktopActionOptions = WalletActionOptions & {
  awaitDialog?: (dialog: Locator) => Promise<void>
  onDialogVisible?: (dialog: Locator) => Promise<void>
}

export interface DesktopAdapterSession extends WalletAdapterSession {
  readonly wallet: DesktopWalletName
  readonly profile: DesktopProfile
  readonly walletHandle: Awaited<ReturnType<typeof launchDesktopWallet>>
  readonly browser: Browser
  readonly consumerContext: BrowserContext
  readonly appPage: Page
  readonly log: ReturnType<typeof createAttemptLog>
  pair(descriptor: string): Promise<void>
  walletEndpoints(): string[]
  approve(action: WalletAction, options?: DesktopActionOptions): Promise<void>
  reject(action: WalletAction, options?: DesktopActionOptions): Promise<void>
}

// The text a wallet's signing dialog must show for the lifecycle test's own request.
export const desktopSignRequester = (wallet: DesktopWalletName) =>
  desktopProfile(wallet).signRequester(desktopWalletLabels[wallet] + ' lifecycle test')

// One adapter drives every desktop wallet. The wallet name selects the pinned artifact and the UI profile.
export function desktopAdapter(wallet: DesktopWalletName): WalletAdapter<DesktopLaunchOptions, DesktopAdapterSession> {
  const label = desktopWalletLabels[wallet]
  return {
    name: wallet,
    steps: desktopSteps,
    async launch({ logPrefix, mnemonic, password, address, scope = 'after-CDP-attachment-including-onboarding', tls }) {
      const profile = desktopProfile(wallet)
      const log = createAttemptLog()
      const externalEndpoints = new Set<string>()
      const walletEndpoints = new Set<string>()
      const walletHandle = await launchDesktopWallet(wallet, logPrefix, tls)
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

      async function handle(action: WalletAction, approve: boolean, options?: DesktopActionOptions) {
        const dialog = action === 'permission' ? profile.permissionDialog(walletHandle.page) : profile.signDialog(walletHandle.page)
        await options?.awaitDialog?.(dialog)
        await options?.onDialogVisible?.(dialog)
        if (action === 'permission') {
          await expect(dialog).toContainText(options?.expectedText ?? label + ' lifecycle test')
          if (approve) await profile.allowPermission(dialog, address)
          else await profile.dismiss(dialog)
          return
        }
        await expect(dialog).toContainText(options?.expectedText ?? profile.signRequester(label + ' lifecycle test'))
        if (approve) {
          await options?.onBeforeUnlock?.()
          try {
            await profile.enterSigningPassword(dialog, password)
          } catch {
            throw new Error(label + ' signing password fill failed; capture was disabled')
          }
          try {
            await profile.sign(dialog)
          } catch {
            throw new Error(label + ' signing Sign click failed; capture was disabled')
          }
          try {
            await expect(dialog).toBeHidden()
          } catch {
            throw new Error(label + ' signing dialog did not close; capture was disabled')
          }
          await options?.onAfterUnlock?.()
        } else {
          await profile.dismiss(dialog)
        }
      }

      return {
        wallet,
        profile,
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
          try {
            await profile.onboard(walletHandle.page, mnemonic, password)
          } catch {
            throw new Error(label + ' onboarding failed; capture was disabled')
          }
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
}
