import { fileURLToPath } from 'node:url'

import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

import { plugins } from './vitest.config.js'

export default defineConfig({
  plugins,
  // @ts-expect-error — oxc is an experimental Vitest option not yet in Vite's types
  oxc: false,
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    include: ['**/*.browser.test.ts'],
    globalSetup: ['./_tests/browser_server.ts'],
    testTimeout: 30_000,
    api: { host: '127.0.0.1' },
    browser: {
      enabled: true,
      headless: true,
      screenshotFailures: false,
      provider: playwright(),
      instances: [
        { browser: 'chromium', name: 'fetchy-chromium' },
        { browser: 'firefox', name: 'fetchy-firefox' },
        { browser: 'webkit', name: 'fetchy-webkit' },
      ],
    },
  },
})
