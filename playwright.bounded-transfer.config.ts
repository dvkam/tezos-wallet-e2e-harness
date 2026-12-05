import { defineConfig } from '@playwright/test'
import path from 'node:path'

const reportDirectory = process.env.TEMPLE_REPORT_DIR ?? 'reports/exploratory'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'temple-bounded-transfer.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 240_000,
  outputDir: path.join(reportDirectory, 'artifacts'),
  reporter: [['list'], ['json', { outputFile: path.join(reportDirectory, 'playwright.json') }]]
})
