import { fileURLToPath } from 'node:url'

import swc from 'unplugin-swc'
import { defineConfig } from 'vitest/config'

import { PORTS } from './internal/settings.js'

// Opt-in e2e project (not in the root vitest projects list). Runs authentication and authorization over a real
// socket — against the dockerized Spring Authorization Server (test/services/oauthserver) and Redis
// (test/services/redis) where a spec needs them — distlock (also distlock/backend/redis/redis.e2e.ts) and the
// caching Redis store (caching/store/redis/redis.e2e.ts) against the dockerized Redis and Valkey, the HTTP cache
// through a staged Redis outage (caching.chaos.e2e.ts) and across two Bun processes, and four that share a lock
// (caching_storefront.e2e.ts), and configuration against the dockerized Spring Cloud Config Server
// (test/services/configserver), and the resilience strategies against a scripted dependency on a local socket
// (resilience_*.e2e.ts), which needs no service, multipart uploads from real clients (multipart.e2e.ts), which needs
// none either, and idempotency against the dockerized PostgreSQL (test/services/postgres): its store
// (idempotency/store/postgres/postgres.e2e.ts) and a payments API
// (idempotency_payments.e2e.ts), and the distlock backend on the same server (distlock/backend/postgres, two specs), and
// the Kafka producer and topic provisioning against the dockerized Kafka
// (test/services/kafka, kafka.e2e.ts), its schema registry support against the dockerized Confluent schema registry
// (kafka_schema_registry.e2e.ts) and its exchanges with a Spring Kafka application (test/services/kafka/spring,
// kafka_spring.e2e.ts), and BullMQ against the dockerized Redis and PostgreSQL (bullmq.e2e.ts), and
// scheduled jobs on a driven clock and in a process of their own (schedule.e2e.ts), which needs no service, and in
// replicas that share a lock on the dockerized Redis (schedule_replicas.e2e.ts). Specs skip
// when their service is not up, unless CAFFEINE_E2E_STRICT=1, which fails them instead, and tests that take more than
// half a minute each skip unless CAFFEINE_E2E_LONG=1. `npm run test:e2e:bun` runs the caching Redis and the distlock
// specs under Bun, on the stores for Bun's own Redis client. Every port comes from internal/settings.ts, and
// `.env.example` lists the variables that move one.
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
  resolve: {
    alias: {
      // Test the working-tree source, not a built dist. A string alias matches by prefix, so the subpath goes first.
      '@caffeinejs/http-node': fileURLToPath(new URL('../../http-node/index.ts', import.meta.url)),
      '@caffeinejs/http/platform': fileURLToPath(new URL('../../http/platform/index.ts', import.meta.url)),
      '@caffeinejs/http/compress': fileURLToPath(new URL('../../http/core/compress/index.ts', import.meta.url)),
      '@caffeinejs/http/multipart': fileURLToPath(new URL('../../http/core/multipart/index.ts', import.meta.url)),
      // One copy of the route registry: the resilience HTTP check reads the routes the source decorators wrote.
      '@caffeinejs/http/decorators/registrar': fileURLToPath(
        new URL('../../http/decorators/registrar/index.ts', import.meta.url),
      ),
      '@caffeinejs/http': fileURLToPath(new URL('../../http/index.ts', import.meta.url)),
      ...Object.fromEntries(
        ['aop', 'bulkhead', 'circuitbreaker', 'fallback', 'http', 'otel', 'ratelimiter', 'retry', 'timelimiter'].map(
          subpath => [
            `@caffeinejs/resilience/${subpath}`,
            fileURLToPath(new URL(`../../resilience/${subpath}/index.ts`, import.meta.url)),
          ],
        ),
      ),
      '@caffeinejs/resilience': fileURLToPath(new URL('../../resilience/index.ts', import.meta.url)),
      ...Object.fromEntries(
        ['aop', 'http', 'store/encrypted', 'store/memory', 'store/postgres', 'testing'].map(subpath => [
          `@caffeinejs/idempotency/${subpath}`,
          fileURLToPath(new URL(`../../idempotency/${subpath}/index.ts`, import.meta.url)),
        ]),
      ),
      '@caffeinejs/idempotency': fileURLToPath(new URL('../../idempotency/index.ts', import.meta.url)),
      '@caffeinejs/distlock/backend/redis': fileURLToPath(
        new URL('../../distlock/backend/redis/index.ts', import.meta.url),
      ),
      '@caffeinejs/distlock/backend/redisbun': fileURLToPath(
        new URL('../../distlock/backend/redisbun/index.ts', import.meta.url),
      ),
      '@caffeinejs/distlock/backend/memory': fileURLToPath(
        new URL('../../distlock/backend/memory/index.ts', import.meta.url),
      ),
      '@caffeinejs/distlock': fileURLToPath(new URL('../../distlock/index.ts', import.meta.url)),
      '@caffeinejs/kafka/otel': fileURLToPath(new URL('../../kafka/otel/index.ts', import.meta.url)),
      '@caffeinejs/kafka': fileURLToPath(new URL('../../kafka/index.ts', import.meta.url)),
      '@caffeinejs/bullmq/otel': fileURLToPath(new URL('../../bullmq/otel/index.ts', import.meta.url)),
      '@caffeinejs/schedule': fileURLToPath(new URL('../../schedule/index.ts', import.meta.url)),
      '@caffeinejs/bullmq': fileURLToPath(new URL('../../bullmq/index.ts', import.meta.url)),
      // Source too, so it runs on the one copy of @caffeinejs/http above, not a second one from dist.
      '@caffeinejs/static/build': fileURLToPath(new URL('../../static/build/index.ts', import.meta.url)),
      '@caffeinejs/static': fileURLToPath(new URL('../../static/index.ts', import.meta.url)),
    },
  },
  test: {
    name: 'e2e',
    include: ['**/*.e2e.ts'],
    environment: 'node',
    env: {
      POSTGRES_URL: process.env.POSTGRES_URL ?? `postgres://caffeine@127.0.0.1:${PORTS.postgres}/caffeine`,
      REDIS_URL: process.env.REDIS_URL ?? `redis://127.0.0.1:${PORTS.redis}`,
      REDIS_CLUSTER_URL: process.env.REDIS_CLUSTER_URL ?? `redis://127.0.0.1:${PORTS.redisCluster}`,
      VALKEY_URL: process.env.VALKEY_URL ?? `redis://127.0.0.1:${PORTS.valkey}`,
      VALKEY_CLUSTER_URL: process.env.VALKEY_CLUSTER_URL ?? `redis://127.0.0.1:${PORTS.valkeyCluster}`,
    },
    // One file at a time: the sign-in specs listen on the one port the identity provider has registered as their
    // redirect URI, so two of them cannot hold it at once.
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    passWithNoTests: true,
  },
})
