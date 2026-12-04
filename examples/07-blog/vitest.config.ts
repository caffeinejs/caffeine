import { defineConfig } from 'vitest/config'

// Vitest project for the 07-blog example, so its specs run in the root `npm test`. `globalSetup` builds the site
// from the current sources into a temporary directory: the specs serve the real VitePress output and its variants.
export default defineConfig({
  test: {
    name: 'example-blog',
    globalSetup: ['./vitest.globalsetup.ts'],
    include: ['src/**/*.test.ts', 'site/.vitepress/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
  },
})
