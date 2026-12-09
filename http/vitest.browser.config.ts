import { fileURLToPath } from 'node:url'

import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

import { plugins, sourceAliases } from './vitest.config.js'

export default defineConfig({
  plugins,
  // @ts-expect-error — oxc is an experimental Vitest option not yet in Vite's types
  oxc: false,
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: { alias: sourceAliases },
  test: {
    include: ['**/*.browser.test.ts'],
    globalSetup: [
      './core/multipart/_tests/browser_server.ts',
      './core/helmet/_tests/browser_server.ts',
      './core/sse/_tests/browser_server.ts',
    ],
    testTimeout: 30_000,
    api: { host: '127.0.0.1' },
    browser: {
      enabled: true,
      headless: true,
      screenshotFailures: false,
      provider: playwright(),
      instances: [
        { browser: 'chromium', name: 'http-chromium' },
        { browser: 'firefox', name: 'http-firefox' },
        { browser: 'webkit', name: 'http-webkit' },
      ],
    },
  },
})
