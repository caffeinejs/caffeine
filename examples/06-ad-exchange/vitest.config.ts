import { fileURLToPath } from 'node:url'

import swc from 'unplugin-swc'
import { defineConfig } from 'vitest/config'

// Vitest project for the ad exchange example, so its specs run in `npm test`. They boot the real application, `test`
// profile, against fake DSPs on real sockets: no Docker and no VLatte. The example uses TC39 decorators, through SWC.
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
  oxc: false,
  resolve: {
    alias: {
      // Test the working-tree source of the HTTP package, so the controllers and the server share one router
      // registry. The subpath entries precede the bare package: a string alias matches by prefix.
      '@caffeinejs/http/decorators/registrar': fileURLToPath(
        new URL('../../http/decorators/registrar/index.ts', import.meta.url),
      ),
      '@caffeinejs/http-node': fileURLToPath(new URL('../../http-node/index.ts', import.meta.url)),
      '@caffeinejs/http/platform': fileURLToPath(new URL('../../http/platform/index.ts', import.meta.url)),
      '@caffeinejs/http/compress': fileURLToPath(new URL('../../http/core/compress/index.ts', import.meta.url)),
      '@caffeinejs/http': fileURLToPath(new URL('../../http/index.ts', import.meta.url)),
      // Source too, so it runs on the one copy of @caffeinejs/http above, not a second one from dist.
      '@caffeinejs/o11y/http': fileURLToPath(new URL('../../o11y/http/index.ts', import.meta.url)),
      '@caffeinejs/o11y/aop': fileURLToPath(new URL('../../o11y/aop/index.ts', import.meta.url)),
      '@caffeinejs/o11y': fileURLToPath(new URL('../../o11y/index.ts', import.meta.url)),
    },
  },
  test: {
    name: 'example-ad-exchange',
    // The `test` profile layers config/application-test.yaml, with an OS-assigned port, over the base file.
    env: { CAFFEINE_PROFILES: 'test' },
    include: ['**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    pool: 'forks',
  },
})
