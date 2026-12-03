import { fileURLToPath } from 'node:url'

import { config as loadEnv } from 'dotenv'
import swc from 'unplugin-swc'
import { defineConfig } from 'vitest/config'

// Load the repo-root .env (where the PETSTORE_GITHUB_* credentials live) and hand the
// parsed values to the test workers via `test.env`. Vitest runs specs in worker threads, so a bare
// `dotenv/config` in this config file would not reach them. Absent .env → {} → the placeholders' fallbacks
// apply, so the suite stays green offline. Real creds only matter for manual runs;
// GitHub's interactive login cannot complete in an automated test (the flow spec stubs GitHub).
const rootEnv = loadEnv({ path: fileURLToPath(new URL('../../.env', import.meta.url)) }).parsed ?? {}

// Vitest project for the 03-petstore example so its specs surface in the test explorer and in
// `npm test`. `globalSetup` runs `npm run generate` only when `src/root.gen.mod.ts` or the
// Prisma client is missing. Forks: Prisma is not safe under Vitest `threads`. The example uses
// TC39 decorators (swc transform) and Prisma/PostgreSQL — specs that need a live DB must be
// docker-gated (skip when the DB is down), mirroring test/e2e, so the default suite stays green
// offline.
export default defineConfig({
  plugins: [
    swc.vite({
      // Vite already applied the dist file's source map; SWC must not apply it again.
      inputSourceMap: false,
      jsc: {
        parser: { syntax: 'typescript', tsx: true, decorators: true },
        transform: {
          decoratorVersion: '2022-03',
          react: { runtime: 'automatic', importSource: '@kitajs/html' },
        },
        target: 'es2022',
      },
    }),
  ],
  oxc: false,
  resolve: {
    alias: {
      // Test the working-tree source, not a built dist. Everything that touches the router registry must be
      // source, so the client, the controllers, @APIGroup/@Operation and getRouteGroup all share one instance of
      // it — the registry is a module-level WeakMap, and a second copy silently loses every registration made
      // against the first.
      //
      // Order matters: a string alias matches by prefix, so the subpath entry has to precede the bare package
      // or '@caffeinejs/http/decorators/registrar' rewrites to '<...>/http/index.ts/decorators/registrar'.
      '@caffeinejs/http/decorators/registrar': fileURLToPath(
        new URL('../../http/decorators/registrar/index.ts', import.meta.url),
      ),
      // Source too, so `@HTTPIdempotent` records its route options on the one copy of @caffeinejs/http below. The
      // subpaths first, for the prefix match the note above describes.
      '@caffeinejs/idempotency/http': fileURLToPath(new URL('../../idempotency/http/index.ts', import.meta.url)),
      '@caffeinejs/idempotency/store/memory': fileURLToPath(
        new URL('../../idempotency/store/memory/index.ts', import.meta.url),
      ),
      '@caffeinejs/idempotency/store/postgres': fileURLToPath(
        new URL('../../idempotency/store/postgres/index.ts', import.meta.url),
      ),
      '@caffeinejs/idempotency': fileURLToPath(new URL('../../idempotency/index.ts', import.meta.url)),
      '@caffeinejs/http-node': fileURLToPath(new URL('../../http-node/index.ts', import.meta.url)),
      '@caffeinejs/http/platform': fileURLToPath(new URL('../../http/platform/index.ts', import.meta.url)),
      '@caffeinejs/http/compress': fileURLToPath(new URL('../../http/core/compress/index.ts', import.meta.url)),
      '@caffeinejs/http': fileURLToPath(new URL('../../http/index.ts', import.meta.url)),
      // Source too, because `HTMLResult extends Responder` from @caffeinejs/http: resolved from dist, it would
      // extend a *different* Responder than the adapter checks for, and every HTML route would come back as JSON.
      '@caffeinejs/html': fileURLToPath(new URL('../../html/index.ts', import.meta.url)),
      '@caffeinejs/openapi': fileURLToPath(new URL('../../openapi/index.ts', import.meta.url)),
      // Source too, so it runs on the one copy of @caffeinejs/http above, not a second one from dist. The subpath
      // first, for the prefix match the note above describes.
      '@caffeinejs/static/build': fileURLToPath(new URL('../../static/build/index.ts', import.meta.url)),
      '@caffeinejs/static': fileURLToPath(new URL('../../static/index.ts', import.meta.url)),
      // Source too, so it runs on the one copy of @caffeinejs/http above, not a second one from dist.
      '@caffeinejs/devtools': fileURLToPath(new URL('../../devtools/index.ts', import.meta.url)),
      // Source too, so it runs on the one copy of @caffeinejs/http above, not a second one from dist. The subpaths
      // first, for the prefix match the note above describes.
      '@caffeinejs/o11y/http': fileURLToPath(new URL('../../o11y/http/index.ts', import.meta.url)),
      '@caffeinejs/o11y/aop': fileURLToPath(new URL('../../o11y/aop/index.ts', import.meta.url)),
      '@caffeinejs/o11y': fileURLToPath(new URL('../../o11y/index.ts', import.meta.url)),
      '@caffeinejs/testing/http': fileURLToPath(new URL('../../testing/http/index.ts', import.meta.url)),
      '@caffeinejs/testing': fileURLToPath(new URL('../../testing/index.ts', import.meta.url)),
      '@caffeinejs/brewer': fileURLToPath(new URL('../../brewer/index.ts', import.meta.url)),
    },
  },
  test: {
    name: 'example-petstore',
    // The `test` profile layers config/application-test.yaml, with OS-assigned ports, over the base file.
    env: { ...rootEnv, CAFFEINE_PROFILES: 'test' },
    globalSetup: ['./vitest.globalsetup.ts'],
    include: ['**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    passWithNoTests: true,
    pool: 'forks',
    maxWorkers: 2,
    sequence: {
      groupOrder: 1,
    },
  },
})
