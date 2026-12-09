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
    name: 'idempotency',
    // A process of its own: Node 24's V8 can abort a process whose worker threads stop while PGlite's WebAssembly is
    // freed beside them (nodejs/node#66366).
    pool: 'forks',
    include: ['**/*.test.ts'],
    environment: 'node',
    passWithNoTests: true,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
})
