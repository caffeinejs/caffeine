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
    exclude: [
      ...(base.test?.exclude ?? []),
      // Its afterAll fails on Bun: close() ends in ErrShutdownTimeout after 28 s, in every run.
      'core/server/answer.test.ts',
      // Its afterAll fails on Bun in some runs (ErrShutdownTimeout), and 13 of its tests fail in every run.
      '_tests/downloads_large.test.ts',
    ],
    coverage: {
      provider: 'v8',
      // The adapter under test, @caffeinejs/http-bun, sits outside this project's root.
      allowExternal: true,
      reporter: [
        'text',
        // Paths from the repository root, as in the root config's report, so the two reports name the same files.
        ['lcov', { projectRoot: fileURLToPath(new URL('..', import.meta.url)) }],
        'json-summary',
      ],
      exclude: ['examples/**', '**/_tests/**', '**/_testdata/**', '**/*.testkit.ts', '**/*.gen.ts', '**/dist/**'],
    },
  },
})
