import { chromium, expect, type BrowserContext, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { observeExternalEndpoints, observeSandboxHealth } from '../sandbox-health.ts'
import { onboard as onboardKukai } from '../kukai-onboard.ts'
import { kukaiSteps } from '../../scripts/kukai-verdict.ts'
import type { WalletAction, WalletActionOptions, WalletAdapter, WalletAdapterSession, WalletIdentity } from '../wallet-adapter.ts'

export type KukaiLaunchOptions = {
  appOrigin: string
  walletOrigin: string
  profileRoot: string
  password: string
  identity: WalletIdentity
  expectedPayloadText: string
  scope?: string
}

export interface KukaiAdapterSession extends WalletAdapterSession {
  readonly context: BrowserContext
  readonly walletPage: Page
  readonly profile: string
}

export const kukaiAdapter: WalletAdapter<KukaiLaunchOptions, KukaiAdapterSession> = {
  name: 'kukai',
  steps: kukaiSteps,
  async launch({
    appOrigin,
    walletOrigin,
    profileRoot,
    password,
    identity,
    expectedPayloadText,
    scope = 'wallet-startup-and-post-onboarding'
  }) {
    const profile = await mkdtemp(path.join(profileRoot, 'kukai-'))
    const context = await chromium.launchPersistentContext(profile, { headless: false, channel: 'chromium' }).catch(async error => {
      await rm(profile, { recursive: true, force: true })
      throw error
    })
    context.setDefaultTimeout(25_000)
    const walletPage = await context.newPage()
    const health = observeSandboxHealth(context, appOrigin, walletOrigin, scope)
    const externalEndpoints = observeExternalEndpoints(context)

    async function handle(action: WalletAction, approve: boolean, options?: WalletActionOptions) {
      if (action === 'permission') {
        const modal = walletPage.locator('app-permission-request .kukai-modal')
        await expect(modal).toBeVisible({ timeout: 60_000 })
        await expect(modal).toContainText(options?.expectedText ?? 'Kukai lifecycle test')
        await expect(modal).toContainText(identity.address.slice(0, 5))
        if (approve) await modal.getByRole('button', { name: 'Connect', exact: true }).click()
        else await modal.locator('.close').click()
        await expect(modal).toBeHidden()
        return
      }
      const modal = walletPage.locator('app-sign-expr .kukai-modal')
      await expect(modal).toBeVisible({ timeout: 60_000 })
      await expect(modal.locator('textarea')).toHaveValue(expectedPayloadText)
      if (approve) {
        await options?.onBeforeUnlock?.()
        try {
          await modal.getByPlaceholder('Password', { exact: true }).fill(password)
          await modal.getByRole('button', { name: 'Sign', exact: true }).click()
          await expect(modal).toBeHidden()
        } catch {
          throw new Error('Kukai signing unlock failed; secret-entry diagnostics intentionally omitted')
        }
        await options?.onAfterUnlock?.()
      } else {
        await modal.locator('.close').click()
        await expect(modal).toBeHidden()
      }
    }

    return {
      wallet: 'kukai',
      context,
      walletPage,
      profile,
      browserVersion: context.browser()?.version(),
      async onboard() {
        try {
          await onboardKukai(walletPage, password, walletOrigin, identity)
        } catch (error) {
          throw new Error('Kukai onboarding failed: ' + String(error).replaceAll(password, '[redacted]').replaceAll(identity.mnemonic, '[seed omitted]'))
        }
      },
      async pair(descriptor: string) {
        await walletPage.goto(walletOrigin + '/?type=tzip10&data=' + encodeURIComponent(descriptor))
      },
      approve: (action, options) => handle(action, true, options),
      reject: (action, options) => handle(action, false, options),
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
