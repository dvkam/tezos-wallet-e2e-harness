import { defineConfig } from '@playwright/test'
import path from 'node:path'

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
  webServer: process.env.TEMPLE_APP_ORIGIN ? undefined : {
    command: 'npm run preview -- --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false
  }
})
