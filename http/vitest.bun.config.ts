import { fileURLToPath } from 'node:url'

import { defineConfig, type ViteUserConfig } from 'vitest/config'

import config from './vitest.config.js'

// The base config's object: its `@ts-expect-error` on `oxc` leaves `defineConfig`'s return typed as every overload's.
const base: ViteUserConfig = config

// Every suite, on Bun: `platform/adapter.testkit.ts` hands each one `bun()`. It runs only under Bun, through
// `npm run test:bun`.
export default defineConfig({
  ...base,
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    ...base.test,
    name: 'http (bun)',
    pool: 'forks',
    exclude: base.test?.exclude ?? [],
  },
})
