// Run by `bun <file> <redis url> <key prefix> <catalog origin>` from test/e2e/caching_storefront.e2e.ts: one instance
// of a storefront in front of a catalog service, on the built packages with the Bun adapter, its responses cached in
// Redis through Bun's own client. It prints one line with where it listens.

import { HTTPCaching } from '@caffeinejs/caching/http'
import { BunRedisHTTPCacheStore } from '@caffeinejs/caching/store/redisbun'
import { createWebApplication, Router, type IContext } from '@caffeinejs/http'
import { bun } from '@caffeinejs/http-bun'
import { Hour, Second } from '@caffeinejs/std/duration'
import { RedisClient } from 'bun'

const [redisURL, prefix, catalog] = process.argv.slice(2)
if (redisURL === undefined || prefix === undefined || catalog === undefined) {
  throw new Error('Expected a Redis URL, a key prefix and the origin of the catalog')
}

// The options caching/README.md gives. The connection is awaited, so that the first page rendered is stored.
const client = new RedisClient(redisURL, { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 })
await client.connect()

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

const app = createWebApplication({ adapter: bun() })
  .use(
    HTTPCaching(b =>
      b.store(new BunRedisHTTPCacheStore(client, { prefix, tagTtl: 1 * Hour })).storeTimeout(1 * Second),
    ),
  )
  .mount(products)

await app.run({ host: '127.0.0.1', port: 0 })

console.log(JSON.stringify({ origin: app.address!.origin }))
