import { CaffeineIoC } from '@caffeinejs/di'
import { ErrHTTPNotFound, Router, createWebApplication, type IContext } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { MemoryHTTPCacheStore } from '../../store/memory/index.js'
import { cachePlugin, type CacheControlOptions, type CacheHitEvent, type CacheMissEvent } from '../index.js'

/**
 * The cache adds its hooks to the route beside the ones the route declares itself, and the HEAD route of a GET shares
 * them all.
 */
describe('a route that declares hooks of its own', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  // Hooks doubled on the route, or on its HEAD twin, would run the cache twice per request and report every
  // outcome twice.
  it('runs the cache once per request, on the route and on its HEAD twin', async () => {
    const misses: CacheMissEvent[] = []
    const hits: CacheHitEvent[] = []
    const router = new Router('')
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second } })
      .onBeforeValidation(async () => {})
      .onBeforeValidation(async () => {})
      .onSend(async () => {})
      .onSend(async () => {})
      .handler(() => ({ ok: true }))

    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .use(
        cachePlugin({
          store: new MemoryHTTPCacheStore(),
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
          observer: { onMiss: event => misses.push(event), onHit: event => hits.push(event) },
        }),
      )
      .mount(router)
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/data')
    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect([misses.length, hits.length]).toEqual([1, 0])

    const headMiss = await app.request('/data', { method: 'HEAD' })
    expect(headMiss.headers.get('x-cache')).toBe('MISS')
    expect([misses.length, hits.length]).toEqual([2, 0])

    const head = await app.request('/data', { method: 'HEAD' })
    expect(head.headers.get('x-cache')).toBe('HIT')
    expect([misses.length, hits.length]).toEqual([2, 1])
  })

  // A hook at the lookup's own point comes before it wherever it was added, so it sees a hit as it sees a miss.
  it("runs the server's, a plugin's, the router's and the route's onBeforeValidation hooks on a hit", async () => {
    const trace: string[] = []
    let handled = 0
    const router = new Router('')
      .use(({ server }) => {
        server.onBeforeValidation(() => void trace.push('plugin'))
      })
      .onBeforeValidation(() => void trace.push('router'))
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second } })
      .onBeforeValidation(() => void trace.push('route'))
      .handler(() => ({ n: ++handled }))

    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .onBeforeValidation(() => void trace.push('server'))
      .use(
        cachePlugin({
          store: new MemoryHTTPCacheStore(),
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
        }),
      )
      .mount(router)
    close = () => app.close()
    await app.bootstrap()
    await app.request('/data')
    trace.length = 0

    const hit = await app.request('/data')

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(trace).toEqual(['server', 'plugin', 'router', 'route'])
    expect(handled).toBe(1)
  })
})

/** Something else answers before the cache looks at the request. The answer may be for its caller alone. */
describe('an answer given before the cache runs', () => {
  const asks = { 'x-mine': '1' }
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  // Answers a caller that asks for it, and lets any other go on to the handler.
  function mine(ctx: IContext): void {
    if (ctx.req.hasHeader('x-mine')) {
      ctx.body('mine')
    }
  }

  // `define` adds what answers early. `events` holds `store` for each response stored, and why each other was left out.
  async function start(define: (router: Router) => unknown, options: CacheControlOptions = {}) {
    const events: string[] = []
    const router = new Router('')
    define(router)
    router
      .get('/page')
      .config({ cache: { ttl: 60 * Second, ...options } })
      .handler(() => 'page')

    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .use(
        cachePlugin({
          store: new MemoryHTTPCacheStore(),
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
          observer: {
            onStore: () => void events.push('store'),
            onSkip: event => void events.push(event.reason),
          },
        }),
      )
      .mount(router)
    close = () => app.close()
    await app.bootstrap()

    const get = async (headers: Record<string, string> = {}, method = 'GET') => {
      const res = await app.request('/page', { method, headers })
      return { status: res.status, headers: res.headers, cache: res.headers.get('x-cache'), body: await res.text() }
    }

    return { get, events }
  }

  it.each([
    ['onRequest', (router: Router) => router.onRequest(mine)],
    ['onBeforeValidation', (router: Router) => router.onBeforeValidation(mine)],
  ])('by an %s hook is not stored: every other caller gets the page', async (_point, define) => {
    const { get, events } = await start(define)

    const first = await get(asks)
    const miss = await get()
    const second = await get(asks)
    const hit = await get()

    expect([first.body, second.body]).toEqual(['mine', 'mine'])
    expect([miss.cache, miss.body]).toEqual(['MISS', 'page'])
    expect([hit.cache, hit.body]).toEqual(['HIT', 'page'])
    expect(events).toEqual(['store'])
  })

  // One refused caller must not take the page down for the others.
  it('by a guard is not stored, with a status the route stores', async () => {
    const { get } = await start(
      router =>
        router.guards([
          ctx => {
            if (ctx.req.hasHeader('x-mine')) {
              throw new ErrHTTPNotFound()
            }
            return true
          },
        ]),
      { statusCodes: [200, 404], vary: ['Accept'] },
    )

    const refused = await get(asks)
    const other = await get()

    expect(refused.status).toBe(404)
    expect([other.status, other.cache, other.body]).toEqual([200, 'MISS', 'page'])
  })

  it('on a route with tags is not reported as left out of the store', async () => {
    const { get, events } = await start(router => router.onRequest(mine), { tags: ['pages'] })

    const res = await get(asks)

    expect(res.body).toBe('mine')
    expect(events).toEqual([])
  })

  it('goes out as it was written: whole, with its own ETag and no header of the cache', async () => {
    const { get } = await start(router =>
      router.onRequest(ctx => {
        ctx.header('ETag', '"mine"').body('mine')
      }),
    )

    const res = await get({ 'if-none-match': '"mine"' })

    expect([res.status, res.body]).toEqual([200, 'mine'])
    expect(res.headers.get('etag')).toBe('"mine"')
    expect(res.headers.get('last-modified')).toBe(null)
    expect(res.headers.get('cache-control')).toBe(null)
  })

  it('still says no-store on a route that stores nothing', async () => {
    const { get } = await start(router => router.onRequest(mine), { noStore: true })

    const res = await get(asks)

    expect([res.body, res.headers.get('cache-control')]).toEqual(['mine', 'no-store'])
  })

  it('names what the route varies on: a proxy may keep it', async () => {
    const { get } = await start(router => router.onRequest(mine), { vary: ['Accept-Language'] })

    const res = await get(asks)

    expect([res.body, res.headers.get('vary')]).toEqual(['mine', 'Accept-Language'])
  })

  it('keeps the Cache-Control its hook wrote', async () => {
    const { get } = await start(router =>
      router.onRequest(ctx => {
        ctx.header('Cache-Control', 'public, max-age=9').body('mine')
      }),
    )

    const res = await get()

    expect([res.body, res.headers.get('cache-control')]).toEqual(['mine', 'public, max-age=9'])
  })

  it('says no more to a caller with credentials than to any other', async () => {
    const { get } = await start(router => router.onRequest(mine))

    const early = await get({ ...asks, authorization: 'Bearer token' })
    const page = await get({ authorization: 'Bearer token' })

    expect(early.body).toBe('mine')
    expect(['x-cache', 'cache-control', 'etag'].map(name => early.headers.get(name))).toEqual([null, null, null])
    expect([page.body, page.cache, page.headers.get('cache-control')]).toEqual([
      'page',
      'BYPASS',
      'private, max-age=60',
    ])
  })

  it('to a HEAD is not stored', async () => {
    const { get, events } = await start(router => router.onRequest(mine))

    const early = await get(asks, 'HEAD')
    const page = await get({}, 'HEAD')

    expect([early.status, early.cache]).toEqual([200, null])
    expect([page.status, page.cache]).toEqual([200, 'MISS'])
    expect(events).toEqual(['store'])
  })

  it('by a stream goes out whole, and no copy of it is stored', async () => {
    const { get, events } = await start(router =>
      router.onRequest(ctx => {
        if (ctx.req.hasHeader('x-mine')) {
          ctx.body(new Blob(['mi', 'ne']).stream())
        }
      }),
    )

    const early = await get(asks)
    const page = await get()

    expect(early.body).toBe('mine')
    expect([page.cache, page.body]).toEqual(['MISS', 'page'])
    expect(events).toEqual(['store'])
  })

  it("differs from one an onBeforeHandler hook gives, which is stored like the handler's", async () => {
    const { get, events } = await start(router => router.onBeforeHandler(mine))

    const first = await get(asks)
    const next = await get()

    expect([first.cache, first.body]).toEqual(['MISS', 'mine'])
    expect([next.cache, next.body]).toEqual(['HIT', 'mine'])
    expect(events).toEqual(['store'])
  })
})
