import { expect, type BrowserContext } from '@playwright/test'
import { rm } from 'node:fs/promises'
import { clickUntilClosed } from '../confirm-click.ts'
import { observeExternalEndpoints, observeSandboxHealth } from '../sandbox-health.ts'
import { fixture, launchTemple, onboard as onboardTemple, templeProfile, walletWait } from '../temple-browser.ts'
import { lifecycleSteps } from '../../scripts/lifecycle-verdict.ts'
import type { WalletAction, WalletActionOptions, WalletAdapter, WalletAdapterSession } from '../wallet-adapter.ts'

export type TempleLaunchOptions = {
  appOrigin: string
  mnemonic?: string
  scope?: string
}

export interface TempleAdapterSession extends WalletAdapterSession {
  readonly context: BrowserContext
  readonly profile: string
  readonly extensionId: string
}

async function resolveExtensionId(context: BrowserContext): Promise<string> {
  await expect.poll(
    () => context.serviceWorkers()[0]?.url() ?? context.pages().find(page => page.url().startsWith('chrome-extension:'))?.url(),
    { timeout: 20_000 }
  ).toBeTruthy()
  const url = context.serviceWorkers()[0]?.url() ?? context.pages().find(page => page.url().startsWith('chrome-extension:'))?.url()
  if (!url) throw new Error('Temple extension origin is missing')
  return new URL(url).hostname
}

export const templeAdapter: WalletAdapter<TempleLaunchOptions, TempleAdapterSession> = {
  name: 'temple',
  steps: lifecycleSteps,
  async launch({ appOrigin, mnemonic = fixture.mnemonic, scope = 'wallet-startup-and-post-onboarding' }) {
    const profile = await templeProfile()
    const context = await launchTemple(profile).catch(async error => {
      await rm(profile, { recursive: true, force: true })
      throw error
    })
    const extensionId = await resolveExtensionId(context)
    const health = observeSandboxHealth(context, appOrigin, 'chrome-extension://' + extensionId, scope)
    const externalEndpoints = observeExternalEndpoints(context)

    async function confirm(action: WalletAction, approve: boolean, options?: WalletActionOptions) {
      const popup = context.waitForEvent('page', { predicate: page => page.url().includes('/confirm.html') })
      const [confirmation] = await Promise.all([popup, options?.trigger ? options.trigger() : Promise.resolve()])
      await expect(confirmation.locator('body')).toContainText(options?.expectedText ?? 'Temple stable baseline', { timeout: walletWait })
      const id = action === 'permission'
        ? 'ConfirmPage/ConnectAction/' + (approve ? 'ConnectButton' : 'CancelButton')
        : 'ConfirmPage/SignAction/' + (approve ? 'SignButton' : 'RejectButton')
      await clickUntilClosed(confirmation, id)
    }

    return {
      wallet: 'temple',
      context,
      profile,
      extensionId,
      browserVersion: context.browser()?.version(),
      async onboard() {
        await onboardTemple(context, mnemonic)
      },
      approve: (action, options) => confirm(action, true, options),
      reject: (action, options) => confirm(action, false, options),
      health: () => health(),
      externalEndpoints: () => externalEndpoints(),
      async close() {
        try {
          await context.close()
        } finally {
          await rm(profile, { recursive: true, force: true })
        }
      }
    }
  }
}
