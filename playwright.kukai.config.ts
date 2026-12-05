import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { parseRepeatCount } from './scripts/consumer-workspace.ts'

const report = process.env.WALLET_REPORT_DIR
const hosted = process.env.KUKAI_DISTRIBUTION === 'hosted'
const tezbox = process.env.KUKAI_DISTRIBUTION === 'tezbox-source-variant'
if (!report || !process.env.WALLET_APP_ORIGIN || !process.env.KUKAI_WALLET_ORIGIN) {
  throw new Error('Run through npm run kukai:lifecycle, kukai:hosted, or kukai:tezbox')
}
const repeats = hosted || tezbox ? 1 : parseRepeatCount(process.env.WALLET_REPEATS, 3)
export default defineConfig({
  testDir: './e2e', testMatch: tezbox ? 'kukai-tezbox.spec.ts' : 'kukai.spec.ts', workers: 1, retries: 0,
  repeatEach: repeats,
  timeout: 240_000, globalTimeout: Math.max(265_000, repeats * 255_000), outputDir: path.join(report, 'artifacts'),
  reporter: [['list'], ['json', { outputFile: path.join(report, 'playwright.json') }]]
})
