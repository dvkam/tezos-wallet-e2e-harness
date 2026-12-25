import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { directPreview } from './e2e/direct-preview.ts'

const reportDirectory = process.env.TEMPLE_REPORT_DIR ?? 'reports/exploratory'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'temple-requests.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  outputDir: path.join(reportDirectory, 'artifacts'),
  reporter: [['list'], ['json', { outputFile: path.join(reportDirectory, 'playwright.json') }]],
  webServer: await directPreview()
})
