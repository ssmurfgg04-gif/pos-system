import { defineConfig } from '@playwright/test'

// One shared server + database: run serially so flows see each other's state.
export default defineConfig({
  testDir: './specs',
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  outputDir: './out/test-results',
  reporter: [['list'], ['json', { outputFile: './out/results.json' }], ['html', { outputFolder: './out/html', open: 'never' }]],
  use: {
    baseURL: process.env.BASE_URL || 'http://127.0.0.1:3000',
    viewport: { width: 1366, height: 768 },
    trace: 'retain-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 20_000,
    screenshot: 'only-on-failure',
    locale: 'en-KE',
    timezoneId: 'Africa/Nairobi',
  },
})
