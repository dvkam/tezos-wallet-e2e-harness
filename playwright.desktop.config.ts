import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { desktopWalletName } from './lib/desktop-wallets.ts'
import { parseRepeatCount } from './scripts/consumer-workspace.ts'

const report = process.env.WALLET_REPORT_DIR
if (!report || !process.env.WALLET_APP_ORIGIN) throw new Error('Use the owned desktop wallet runner')
const wallet = desktopWalletName(process.env.DESKTOP_WALLET)
const repeats = parseRepeatCount(process.env.WALLET_REPEATS, 3)
export default defineConfig({
  testDir: './e2e/desktop',
  testMatch: wallet + (process.env.DESKTOP_TEZBOX_RUN_ID ? '-tezbox.spec.ts' : '.spec.ts'),
  timeout: 240_000,
  globalTimeout: Math.max(265_000, repeats * 270_000),
  workers: 1,
  retries: 0,
  repeatEach: repeats,
  outputDir: path.join(report, 'artifacts'),
  reporter: [['list'], ['json', { outputFile: path.join(report, 'playwright.json') }]],
  use: { trace: 'off', screenshot: 'off', video: 'off' }
})
