import { expect, type Locator, type Page } from '@playwright/test'
import type { DesktopWalletName } from '../../lib/desktop-wallets.ts'

export type DesktopNetwork = { name: string; rpcUrl: string; tzktApiUrl: string; tzktExplorerUrl: string }

// The wallet's own screens. Everything the shared adapter and workflows do not know about one wallet's UI lives here.
export type DesktopProfile = {
  onboard(page: Page, mnemonic: string, password: string): Promise<void>
  permissionDialog(page: Page): Locator
  signDialog(page: Page): Locator
  // The text with which a signing dialog names the dApp that asked. A dialog without it is not this test's request.
  signRequester(appName: string): RegExp
  operationDialog(page: Page): Locator
  allowPermission(dialog: Locator, address: string): Promise<void>
  // Closes a request dialog without approving it.
  dismiss(dialog: Locator): Promise<void>
  enterSigningPassword(dialog: Locator, password: string): Promise<void>
  sign(dialog: Locator): Promise<void>
  // Unlocks the operation dialog and returns its enabled approval button without clicking it.
  unlockOperation(dialog: Locator, password: string): Promise<Locator>
  // Adds the network through the wallet's settings, selects it and returns the wallet's first successful RPC read from it.
  addAndSelectNetwork(page: Page, network: DesktopNetwork): Promise<string>
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const dialogTitled = (page: Page, title: string | RegExp) =>
  page.getByRole('dialog').filter({ has: page.getByText(title, { exact: true }) })

const maroni: DesktopProfile = {
  async onboard(page, mnemonic, password) {
    await page.getByRole('button', { name: 'Get started', exact: true }).click()
    await page.getByRole('checkbox').press('Space')
    await expect(page.getByRole('checkbox')).toBeChecked()
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('button', { name: 'I already have a wallet', exact: true }).click()
    await page.getByRole('button', { name: 'Import with Seed Phrase', exact: true }).click()
    await page.getByTestId('select').selectOption('12')
    const inputs = page.getByRole('textbox')
    await expect(inputs).toHaveCount(12)
    for (const [index, word] of mnemonic.split(' ').entries()) {
      const input = inputs.nth(index)
      await input.fill(word)
      await expect(input).toHaveValue(word)
    }
    await page.getByRole('heading', { name: 'Import Seed Phrase', exact: true }).click()
    const continueButton = page.getByRole('button', { name: 'Continue', exact: true })
    await expect(continueButton).toBeEnabled()
    await continueButton.click()
    await page.getByTestId('name').fill('Public baseline test')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Derivation Path', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByTestId('password').fill(password)
    await page.getByTestId('confirmation').fill(password)
    await page.getByRole('button', { name: 'Submit', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeVisible({ timeout: 60_000 })
  },
  permissionDialog: page => dialogTitled(page, 'Permission Request'),
  // The header holds the title and a sentence naming the dApp, so the title is not the header's whole text.
  signDialog: page => dialogTitled(page, /^Sign Payload Request/),
  // Maroni names the requesting dApp in the dialog body.
  signRequester: appName => new RegExp(literal(appName) + ' asks you to sign this payload'),
  operationDialog: page => page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: 'Confirm Transaction', exact: true })
  }),
  async allowPermission(dialog, address) {
    await dialog.getByRole('textbox', { name: /^(?:address|Select Account)$/ }).fill(address)
    await expect(dialog.getByTestId('selected-address-tile-' + address)).toBeVisible()
    await dialog.getByRole('button', { name: 'Allow', exact: true }).click()
  },
  async dismiss(dialog) {
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  },
  async enterSigningPassword(dialog, password) {
    await dialog.getByLabel('Password', { exact: true }).fill(password)
  },
  async sign(dialog) {
    await dialog.getByRole('button', { name: 'Sign', exact: true }).click()
  },
  async unlockOperation(dialog, password) {
    await dialog.getByTestId('password').fill(password)
    await dialog.getByTestId('password').press('Tab')
    const approve = dialog.getByRole('button', { name: 'Confirm Transaction', exact: true })
    await expect(approve).toBeEnabled()
    return approve
  },
  async addAndSelectNetwork(page, network) {
    await page.getByText('Settings', { exact: true }).click()
    await page.getByText('Network Settings', { exact: true }).click()
    await page.getByRole('button', { name: 'Add Network', exact: true }).click()
    const dialog = page.getByRole('dialog').filter({ has: page.getByPlaceholder('mainnet', { exact: true }) })
    await dialog.getByPlaceholder('mainnet', { exact: true }).fill(network.name)
    await dialog.getByPlaceholder('https://prod.tcinfra.net/rpc/mainnet', { exact: true }).fill(network.rpcUrl)
    await dialog.getByRole('textbox', { name: 'Tzkt API URL', exact: true }).fill(network.tzktApiUrl)
    const explorer = dialog.getByRole('textbox', { name: 'Tzkt Explorer URL', exact: true })
    await explorer.fill(network.tzktExplorerUrl)
    await explorer.press('Tab')
    await dialog.getByRole('button', { name: 'Add network', exact: true }).click()
    const row = page.getByTestId('network-' + network.name)
    await expect(row).toContainText(network.rpcUrl)
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url().startsWith(network.rpcUrl + '/chains/main/') &&
        response.request().method() === 'GET' && response.ok()),
      row.getByText(network.name, { exact: true }).click()
    ])
    await expect(row.getByRole('radio', { name: new RegExp('^' + network.name + '\\b') })).toBeChecked()
    await page.getByTestId('close-drawer-button').click()
    return response.url()
  }
}

const dialogHeaded = (page: Page, heading: string) =>
  page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: heading, exact: true }) })

// Amami 0.20.0. Its screens descend from Umami's but use other titles, a hidden checkbox input and a
// derivation step that also asks for the curve.
const amami: DesktopProfile = {
  async onboard(page, mnemonic, password) {
    await page.getByRole('button', { name: 'Get started', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Accept to Continue', exact: true })).toBeVisible()
    await page.getByRole('checkbox').press('Space')
    await expect(page.getByRole('checkbox')).toBeChecked()
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByRole('button', { name: 'I already have a wallet', exact: true }).click()
    await page.getByRole('button', { name: 'Import with Seed Phrase', exact: true }).click()
    const words = mnemonic.split(' ')
    await page.getByTestId('select').selectOption(String(words.length))
    const inputs = page.getByTestId('mnemonic-input')
    await expect(inputs).toHaveCount(words.length)
    for (const [index, word] of words.entries()) {
      const input = inputs.nth(index)
      await input.fill(word)
      await expect(input).toHaveValue(word)
    }
    await page.getByRole('heading', { name: 'Import Seed Phrase', exact: true }).click()
    const continueButton = page.getByRole('button', { name: 'Continue', exact: true })
    await expect(continueButton).toBeEnabled()
    await continueButton.click()
    await page.getByTestId('name').fill('Public baseline test')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    // The fixture account is the first Ed25519 account on the default path. Both are preselected.
    await expect(page.getByRole('heading', { name: 'Derivation Path & Curve', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: "m/44'/1729'/?'/0' — Default", exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Ed25519 (tz1) — Default', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    await page.getByTestId('password').fill(password)
    await page.getByTestId('confirmation').fill(password)
    await page.getByRole('button', { name: 'Submit', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeVisible({ timeout: 60_000 })
  },
  permissionDialog: page => dialogHeaded(page, 'Permission Request'),
  signDialog: page => dialogHeaded(page, 'Signature request'),
  // Amami shows the requesting dApp's name as a heading of its own inside the dialog.
  signRequester: appName => new RegExp(literal(appName)),
  // The sign page is a test ID on the content inside the dialog element.
  operationDialog: page => page.getByRole('dialog').filter({ has: page.getByTestId('TezSignPage') }),
  async allowPermission(dialog, address) {
    await dialog.getByRole('textbox', { name: 'address', exact: true }).fill(address)
    await expect(dialog.getByTestId('selected-address-tile-' + address)).toBeVisible()
    await dialog.getByRole('button', { name: 'Allow', exact: true }).click()
  },
  async dismiss(dialog) {
    // Amami shows toasts inside the dialog layer, each with its own Close button. Take the dialog's.
    await dialog.getByRole('button', { name: 'Close', exact: true }).and(dialog.locator(':not([role="status"] *)')).click()
  },
  async enterSigningPassword(dialog, password) {
    await dialog.getByTestId('password').fill(password)
  },
  async sign(dialog) {
    await dialog.getByRole('button', { name: 'Sign', exact: true }).click()
  },
  async unlockOperation(dialog, password) {
    await dialog.getByTestId('password').fill(password)
    await dialog.getByTestId('password').press('Tab')
    const approve = dialog.getByRole('button', { name: 'Confirm Transaction', exact: true })
    await expect(approve).toBeEnabled()
    return approve
  },
  async addAndSelectNetwork(page, network) {
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Network Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Add Network', exact: true }).click()
    const dialog = dialogHeaded(page, 'Add Network')
    await dialog.getByPlaceholder('mainnet', { exact: true }).fill(network.name)
    await dialog.getByPlaceholder('https://prod.tcinfra.net/rpc/mainnet', { exact: true }).fill(network.rpcUrl)
    await dialog.getByPlaceholder('https://api.shadownet.tzkt.io', { exact: true }).fill(network.tzktApiUrl)
    const explorer = dialog.getByPlaceholder('https://shadownet.tzkt.io', { exact: true })
    await explorer.fill(network.tzktExplorerUrl)
    await explorer.press('Tab')
    await dialog.getByRole('button', { name: 'Add network', exact: true }).click()
    const row = page.getByTestId('network-' + network.name)
    await expect(row).toContainText(network.rpcUrl)
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url().startsWith(network.rpcUrl + '/chains/main/') &&
        response.request().method() === 'GET' && response.ok()),
      row.getByRole('heading', { name: network.name, exact: true }).click()
    ])
    await expect(page.getByRole('radio', { name: network.name + ' ' + network.rpcUrl, exact: true })).toBeChecked()
    await page.getByRole('button', { name: 'Close drawer', exact: true }).click()
    return response.url()
  }
}

const profiles: Record<DesktopWalletName, DesktopProfile> = { maroni, amami }

export const desktopProfile = (wallet: DesktopWalletName): DesktopProfile => profiles[wallet]
