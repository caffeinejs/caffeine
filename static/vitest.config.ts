import swc from 'unplugin-swc'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    swc.vite({
      // Vite already applied the dist file's source map; SWC must not apply it again.
      inputSourceMap: false,
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { decoratorVersion: '2022-03' },
        target: 'es2022',
      },
    }),
  ],
  // @ts-expect-error — oxc is an experimental Vitest option not yet in Vite's types
  oxc: false,
  test: {
    name: 'static',
    // A test holding the libuv threadpool (_tests/threadpool.ts) owns its process's pool only in a process of its own.
    pool: 'forks',
    include: ['**/*.test.ts'],
    globalSetup: ['_tests/global_setup.ts'],
    environment: 'node',
  },
})
