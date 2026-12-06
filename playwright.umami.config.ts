import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { parseRepeatCount } from './scripts/consumer-workspace.ts'

const report = process.env.WALLET_REPORT_DIR
if (!report || !process.env.WALLET_APP_ORIGIN) throw new Error('Use the owned Umami runner')
const repeats = parseRepeatCount(process.env.WALLET_REPEATS, 3)
export default defineConfig({
  testDir: './e2e/umami',
  testMatch: process.env.UMAMI_TEZBOX_RUN_ID ? 'umami-tezbox.spec.ts' : 'umami.spec.ts',
  timeout: 240_000,
  globalTimeout: Math.max(265_000, repeats * 270_000),
  workers: 1,
  retries: 0,
  repeatEach: repeats,
  outputDir: path.join(report, 'artifacts'),
  reporter: [['list'], ['json', { outputFile: path.join(report, 'playwright.json') }]],
  use: { trace: 'off', screenshot: 'off', video: 'off' }
})
