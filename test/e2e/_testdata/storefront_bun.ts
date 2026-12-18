// Run by `bun <file> <redis url> <key prefix> <catalog origin> [<lock redis url> <lock timeout>]` from
// test/e2e/caching_storefront.e2e.ts: one instance of a storefront in front of a catalog service, on the built packages
// with the Bun adapter, its responses cached in Redis through Bun's own client. It prints one line with where it
// listens. Given the last two, its instances share a lock in the Redis at the lock URL, and `GET /_lock` tells how
// often this instance was refused the lock, how often a lock call did not answer, and how many product reads arrived.

import { newNoopLogger } from '@caffeinejs/application/logger'
import { ErrCacheStoreTimeout, HTTPCaching, type HTTPCacheLock } from '@caffeinejs/caching/http'
import { BunRedisHTTPCacheStore } from '@caffeinejs/caching/store/redisbun'
import { CaffeineDistLock, DEFAULT_DIST_LOCK_OPTIONS } from '@caffeinejs/distlock'
import { BunRedisLockBackend } from '@caffeinejs/distlock/backend/redisbun'
import { createWebApplication, Router, type IContext } from '@caffeinejs/http'
import { bun } from '@caffeinejs/http-bun'
import { Hour, parseDuration, Second } from '@caffeinejs/std/duration'
import { RedisClient } from 'bun'

const [redisURL, prefix, catalog, lockURL, lockTimeout] = process.argv.slice(2)
if (redisURL === undefined || prefix === undefined || catalog === undefined) {
  throw new Error('Expected a Redis URL, a key prefix and the origin of the catalog')
}
if ((lockURL === undefined) !== (lockTimeout === undefined)) {
  throw new Error('Expected a lock Redis URL and a lock timeout together')
}

// The options caching/README.md gives. The connection is awaited, so that the first page rendered is stored.
const clientOptions = { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 }
const client = new RedisClient(redisURL, clientOptions)
await client.connect()

// The lock, when given one: the cache's own `DistLock`, over a connection of its own, counting what the spec reads.
const counts = { refused: 0, lockTimeouts: 0, arrived: 0 }
const lockClient = lockURL === undefined ? undefined : new RedisClient(lockURL, clientOptions)
await lockClient?.connect()
const distLock =
  lockClient === undefined
    ? undefined
    : new CaffeineDistLock(new BunRedisLockBackend(lockClient), DEFAULT_DIST_LOCK_OPTIONS, newNoopLogger())
const counting: HTTPCacheLock | undefined =
  distLock === undefined
    ? undefined
    : {
        async tryAcquire(key, options) {
          const lease = await distLock.tryAcquire(key, options)
          if (lease === undefined) {
            counts.refused++
          }

          return lease
        },
      }

const tagOf = (req: IContext['req']): string[] => [`product:${req.param('id')}`]

// What the catalog says under `path`, or a 503 when it has no answer.
async function ask(ctx: IContext, path: string): Promise<object> {
  const res = await fetch(`${catalog}${path}`)
  const body = (await res.json()) as object
  if (!res.ok) {
    ctx.status(503)
    return { error: 'the catalog is down' }
  }

  return { id: ctx.req.param('id'), ...body }
}

const products = new Router('/products')
products
  .get('/:id')
  .config({ cache: { ttl: 60 * Second, tags: tagOf } })
  .handler(ctx => ask(ctx, `/prices/${ctx.req.param('id')}`))
products
  .get('/:id/stock')
  .config({ cache: { ttl: 1 * Second, staleIfError: 60 * Second } })
  .handler(ctx => ask(ctx, `/stock/${ctx.req.param('id')}`))
products
  .get('/:id/thumbnail')
  .config({ cache: { ttl: 60 * Second } })
  .handler(ctx => {
    ctx.header('content-type', 'image/png')
    return Uint8Array.from({ length: 262144 }, (_, i) => i % 256)
  })
products
  .put('/:id')
  .config({ cacheInvalidate: { tags: tagOf } })
  .handler(async ctx => {
    const res = await fetch(`${catalog}/prices/${ctx.req.param('id')}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ctx.req.body()),
    })
    await res.arrayBuffer()
    ctx.status(res.ok ? 204 : 503)
  })

const locks = new Router('/_lock')
locks.get('/').handler(() => counts)

const app = createWebApplication({ adapter: bun() })
  .use(
    HTTPCaching(b => {
      b.store(new BunRedisHTTPCacheStore(client, { prefix, tagTtl: 1 * Hour })).storeTimeout(1 * Second)
      if (counting !== undefined && lockTimeout !== undefined) {
        b.lock(counting)
          .lockTimeout(parseDuration(lockTimeout))
          .observer({
            onError: event => {
              if (event.operation === 'lock' && event.error instanceof ErrCacheStoreTimeout) {
                counts.lockTimeouts++
              }
            },
          })
      }
    }),
  )
  .mount(products)

if (counting !== undefined) {
  app.mount(locks)
  app.onRequest(ctx => {
    if (ctx.req.method === 'GET' && ctx.req.path.startsWith('/products/')) {
      counts.arrived++
    }
  })
}

await app.run({ host: '127.0.0.1', port: 0 })

console.log(JSON.stringify({ origin: app.address!.origin }))
