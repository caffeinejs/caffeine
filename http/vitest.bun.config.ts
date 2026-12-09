import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

import { plugins, sourceAliases } from './vitest.config.js'

// The suites that also run on Bun: each imports `node` from `platform/node.testkit.ts`, which this project resolves to
// one that hands back `bun()`. It runs only under Bun, through `npm run test:bun`.
export default defineConfig({
  plugins,
  // @ts-expect-error — oxc is an experimental Vitest option not yet in Vite's types
  oxc: false,
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: {
    alias: [
      {
        find: /^(?:\.\.?\/)+platform\/node\.testkit\.js$/,
        replacement: fileURLToPath(new URL('./_tests/bun_entry.ts', import.meta.url)),
      },
      { find: '@caffeinejs/http-bun', replacement: fileURLToPath(new URL('../http-bun/index.ts', import.meta.url)) },
      ...sourceAliases,
    ],
  },
  test: {
    name: 'http (bun)',
    pool: 'forks',
    include: ['_tests/http2/*.rfc.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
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
