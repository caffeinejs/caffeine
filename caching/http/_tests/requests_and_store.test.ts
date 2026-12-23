import { brotliCompressSync, gzipSync } from 'node:zlib'

import { CaffeineIoC } from '@caffeinejs/di'
import {
  Controller,
  ErrConfiguration,
  ErrHTTPNotFound,
  Get,
  Header,
  Post,
  Router,
  Status,
  cors,
  createWebApplication,
  version,
  type IContext,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { MiB } from '@caffeinejs/std/bytes'
import { MAX_TIMER_DELAY, Millisecond, Second } from '@caffeinejs/std/duration'
import { LRUCache } from 'lru-cache'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MemoryHTTPCacheStore, type MemoryHTTPCacheRecord } from '../../store/memory/index.js'
import {
  CacheControl,
  CacheInvalidate,
  ErrCacheStoreTimeout,
  HTTPCaching,
  type CacheControlOptions,
  type CacheErrorEvent,
  type CacheMissEvent,
  type CacheObserver,
  type CacheSkipEvent,
  type HTTPCacheEntry,
  type HTTPCacheGetOptions,
  type HTTPCachePutOptions,
  type HTTPCacheRead,
  type HTTPCacheStore,
} from '../index.js'
import { RecordingLogger } from './_log.js'

describe('what a request may ask of the cache', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  // RFC 9111 §5.2.1.5: nothing of a no-store exchange is kept. The cache used to skip the read and store anyway.
  it('stores nothing of a request that said no-store', async () => {
    let calls = 0

    @Controller('/req-no-store')
    class NoStoreRequestController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [NoStoreRequestController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    await app.request('/req-no-store/data', { headers: { 'cache-control': 'No-Store' } })
    const next = await app.request('/req-no-store/data')

    expect(next.headers.get('x-cache')).toBe('MISS')
    expect(await next.json()).toEqual({ n: 2 })
  })

  it('reads a directive whatever its case', async () => {
    let calls = 0

    @Controller('/req-case')
    class CaseController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [CaseController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    await app.request('/req-case/data')
    const fresh = await app.request('/req-case/data', { headers: { 'cache-control': 'No-Cache' } })

    expect(fresh.headers.get('x-cache')).toBe('BYPASS')
    expect(await fresh.json()).toEqual({ n: 2 })
  })

  // RFC 9111 §5.4: Pragma speaks only for a request that sent no Cache-Control.
  it('ignores Pragma next to a Cache-Control header', async () => {
    @Controller('/req-pragma')
    class PragmaController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { ok: true }
      }
    }
    void [PragmaController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    await app.request('/req-pragma/data')
    const res = await app.request('/req-pragma/data', {
      headers: { pragma: 'no-cache', 'cache-control': 'max-age=60' },
    })

    expect(res.headers.get('x-cache')).toBe('HIT')
  })

  // only-if-cached means "do not run the handler for me". An entry too old for the request is no entry.
  it('answers 504 to only-if-cached when the stored entry is older than the request accepts', async () => {
    let calls = 0

    @Controller('/req-only-if-cached')
    class OnlyIfCachedController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [OnlyIfCachedController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    // Only the clock the cache reads an entry's age from is moved; the store's own ttl runs on another.
    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/req-only-if-cached/data')
    vi.setSystemTime(Date.now() + 2100)
    const res = await app.request('/req-only-if-cached/data', {
      headers: { 'cache-control': 'only-if-cached, max-age=1' },
    })

    expect(res.status).toBe(504)
    expect(calls).toBe(1)
  })
})

/**
 * The query is part of the key, but not all of it has to be: a tracking parameter must not give every visitor
 * an entry of their own.
 */
describe('what of the query the key carries', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  const calls = { listed: 0, unlisted: 0, none: 0 }

  @Controller('/query')
  class QueryController {
    @CacheControl({ ttl: 60 * Second, varyByQuery: ['page'] })
    @Get('/listed')
    listed() {
      return { n: ++calls.listed }
    }

    @CacheControl({ ttl: 60 * Second })
    @Get('/unlisted')
    unlisted() {
      return { n: ++calls.unlisted }
    }

    @CacheControl({ ttl: 60 * Second, varyByQuery: [] })
    @Get('/none')
    none() {
      return { n: ++calls.none }
    }
  }
  void [QueryController]

  const status = async (app: { request(url: string): Promise<Response> }, url: string) =>
    (await app.request(url)).headers.get('x-cache')

  it('keeps the parameters a route lists and drops the rest, in any order', async () => {
    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    expect(await status(app, '/query/listed?page=1&utm_source=mail')).toBe('MISS')
    expect(await status(app, '/query/listed?utm_source=ad&page=1')).toBe('HIT')
    expect(await status(app, '/query/listed?page=2')).toBe('MISS')
    expect(await status(app, '/query/listed?page=2&utm_campaign=x')).toBe('HIT')
  })

  it('falls back to the install list, and a route may leave the whole query out', async () => {
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).varyByQuery(['q'])),
    )
    close = () => app.close()
    await app.bootstrap()

    expect(await status(app, '/query/unlisted?q=cat&utm_source=mail')).toBe('MISS')
    expect(await status(app, '/query/unlisted?q=cat')).toBe('HIT')
    expect(await status(app, '/query/unlisted?q=dog')).toBe('MISS')

    expect(await status(app, '/query/none?anything=1')).toBe('MISS')
    expect(await status(app, '/query/none?other=2')).toBe('HIT')
    expect(await status(app, '/query/none')).toBe('HIT')
  })

  it('counts the whole query when nobody lists anything', async () => {
    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    expect(await status(app, '/query/unlisted?a=1')).toBe('MISS')
    expect(await status(app, '/query/unlisted?a=2')).toBe('MISS')
    expect(await status(app, '/query/unlisted?a=1')).toBe('HIT')
  })
})

/** A response the policy would store, left out: the observer is told, with what it would have cost. */
describe('a response left out of the store', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  @Controller('/skip')
  class SkipController {
    @CacheControl({ ttl: 60 * Second })
    @Get('/large')
    large() {
      return 'x'.repeat(200)
    }

    @CacheControl({ ttl: 60 * Second })
    @Get('/small')
    small() {
      return 'x'.repeat(20)
    }

    @CacheControl({ ttl: 60 * Second })
    @Header('Set-Cookie', 'session=1')
    @Get('/cookie')
    cookie() {
      return { ok: true }
    }

    @CacheControl({ ttl: 60 * Second })
    @Get('/empty')
    empty() {}

    @CacheControl({ ttl: 60 * Second })
    @Header('Content-Encoding', 'gzip')
    @Get('/coded')
    coded() {
      return gzipSync('coded')
    }

    @CacheControl({ ttl: 60 * Second, vary: ['Accept-Encoding'] })
    @Header('Content-Encoding', 'gzip')
    @Get('/declared')
    declared() {
      return gzipSync('coded')
    }

    @CacheControl({ ttl: 60 * Second, key: req => `keyed:${req.header('accept-encoding') ?? ''}` })
    @Header('Content-Encoding', 'gzip')
    @Get('/keyed')
    keyed() {
      return gzipSync('coded')
    }
  }
  void [SkipController]

  it('is larger than maxEntrySize: it goes out, is not stored, and is reported', async () => {
    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b =>
        b
          .store(new MemoryHTTPCacheStore())
          .maxEntrySize(100)
          .observer({ onSkip: e => skips.push(e) }),
      ),
    )
    close = () => app.close()
    await app.bootstrap()

    const first = await app.request('/skip/large')
    const second = await app.request('/skip/large')
    await app.request('/skip/small')
    const small = await app.request('/skip/small')

    expect(first.status).toBe(200)
    expect(await first.text()).toBe('x'.repeat(200))
    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(small.headers.get('x-cache')).toBe('HIT')
    expect(skips).toMatchObject([
      { route: { url: '/skip/large' }, reason: 'entry-too-large', size: 200 },
      { route: { url: '/skip/large' }, reason: 'entry-too-large', size: 200 },
    ])
  })

  it.each([
    [24 * MiB, 'HIT', []],
    [24 * MiB + 1, 'MISS', ['entry-too-large', 'entry-too-large']],
  ])('of %i bytes, with no maxEntrySize given, is then a %s', async (size, status, reasons) => {
    const text = 'x'.repeat(size)
    const router = new Router('')
    router
      .get('/default-limit')
      .config({ cache: { ttl: 60 * Second } })
      .handler(() => text)
    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) })))
      .mount(router)
    close = () => app.close()
    await app.bootstrap()

    await app.request('/default-limit')
    const second = await app.request('/default-limit')

    expect(second.headers.get('x-cache')).toBe(status)
    expect(skips.map(skip => skip.reason)).toEqual(reasons)
  })

  it('sets a cookie: it is reported the same way', async () => {
    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) })),
    )
    close = () => app.close()
    await app.bootstrap()

    await app.request('/skip/cookie')

    expect(skips).toMatchObject([{ route: { url: '/skip/cookie' }, reason: 'set-cookie', size: 11 }])
  })

  // RFC 9111 §4.1: coded bytes answer only the requests that accept the coding, such as gzip a compressor wrote, and
  // a key without Accept-Encoding would hand them to a client asking for identity.
  it('carries a content coding the key does not vary on: it goes out, is not stored, and is reported', async () => {
    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) })),
    )
    close = () => app.close()
    await app.bootstrap()

    const first = await app.request('/skip/coded')
    const second = await app.request('/skip/coded')
    const size = gzipSync('coded').byteLength

    expect(first.headers.get('content-encoding')).toBe('gzip')
    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(skips).toMatchObject([
      { route: { url: '/skip/coded' }, reason: 'uncovered-vary', size },
      { route: { url: '/skip/coded' }, reason: 'uncovered-vary', size },
    ])
  })

  it('carries a content coding the key varies on, by vary or by a key function: it is stored', async () => {
    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) })),
    )
    close = () => app.close()
    await app.bootstrap()

    const gzip = { headers: { 'accept-encoding': 'gzip' } }
    await app.request('/skip/declared', gzip)
    const declared = await app.request('/skip/declared', gzip)
    await app.request('/skip/keyed', gzip)
    const keyed = await app.request('/skip/keyed', gzip)

    expect(declared.headers.get('x-cache')).toBe('HIT')
    expect(keyed.headers.get('x-cache')).toBe('HIT')
    expect(skips).toEqual([])
  })

  // CORS sets its headers, Vary: Origin among them, on every answer, a hit included: the stored body fits every origin.
  it('varies on Origin through cors(): it is stored, and each hit answers its own origin', async () => {
    @Controller('/skip-cors')
    class CorsController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/')
      list() {
        return [1, 2, 3]
      }
    }
    void [CorsController]

    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node() })
      .use(cors(c => c.origins('https://a.example', 'https://b.example')))
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) })))
    close = () => app.close()
    await app.bootstrap()

    await app.request('/skip-cors', { headers: { origin: 'https://a.example' } })
    const hit = await app.request('/skip-cors', { headers: { origin: 'https://b.example' } })

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('vary')).toBe('Origin')
    expect(hit.headers.get('access-control-allow-origin')).toBe('https://b.example')
    expect(skips).toEqual([])
  })

  describe('names a request header in its own Vary', () => {
    const alice = { headers: { cookie: 'user=alice' } }
    const bob = { headers: { cookie: 'user=bob' } }

    /** Answers with the cookie it was asked with, under the `Vary` given, if any. */
    const page = (vary?: string) => (ctx: IContext) => {
      if (vary !== undefined) {
        ctx.header('Vary', vary)
      }
      return `for ${ctx.req.header('cookie')}`
    }

    async function start(...routers: Router<any, any, any, any, any>[]) {
      const skips: CacheSkipEvent[] = []
      const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) })))
        .mount(...routers)
      close = () => app.close()
      await app.bootstrap()

      return { app, skips }
    }

    function cached(path: string, vary: string | undefined, options: CacheControlOptions = {}) {
      return new Router(path)
        .get('/')
        .config({ cache: { ttl: 60 * Second, ...options } })
        .handler(page(vary))
    }

    // RFC 9111 §4.1: a stored answer is only for a request whose headers named by `Vary` match.
    it.each(['Cookie', 'Origin, cookie', 'Accept-Encoding, Cookie', 'Accept-Language', 'Accept-Version', '*'])(
      '%s, which the route does not list: it is not stored, and no other client gets it',
      async vary => {
        const { app, skips } = await start(cached('/page', vary))

        await app.request('/page', alice)
        const other = await app.request('/page', bob)

        expect(await other.text()).toBe('for user=bob')
        expect(other.headers.get('x-cache')).toBe('MISS')
        expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary', 'uncovered-vary'])
      },
    )

    it('which the route lists, in any case: each value has its own entry', async () => {
      const { app, skips } = await start(cached('/page', 'Cookie', { vary: ['cookie'] }))

      await app.request('/page', alice)
      const other = await app.request('/page', bob)
      const again = await app.request('/page', alice)

      expect(other.headers.get('x-cache')).toBe('MISS')
      expect(await other.text()).toBe('for user=bob')
      expect(again.headers.get('x-cache')).toBe('HIT')
      expect(await again.text()).toBe('for user=alice')
      expect(skips).toEqual([])
    })

    it('two of them, one of which the route lists: it is not stored', async () => {
      const { app, skips } = await start(cached('/page', 'Accept-Language, Cookie', { vary: ['Accept-Language'] }))

      await app.request('/page', alice)
      const other = await app.request('/page', bob)

      expect(await other.text()).toBe('for user=bob')
      expect(other.headers.get('x-cache')).toBe('MISS')
      expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary', 'uncovered-vary'])
    })

    it('on a route with a key function: it is stored once the route lists the header', async () => {
      const key: CacheControlOptions['key'] = req => `${req.path}:${req.header('cookie')}`
      const { app, skips } = await start(
        cached('/unlisted', 'Cookie', { key }),
        cached('/listed', 'Cookie', { key, vary: ['Cookie'] }),
      )

      await app.request('/unlisted', alice)
      const unlisted = await app.request('/unlisted', alice)
      await app.request('/listed', alice)
      const listed = await app.request('/listed', alice)
      const other = await app.request('/listed', bob)

      expect(unlisted.headers.get('x-cache')).toBe('MISS')
      expect(listed.headers.get('x-cache')).toBe('HIT')
      expect(other.headers.get('x-cache')).toBe('MISS')
      expect(await other.text()).toBe('for user=bob')
      expect(skips.map(skip => [skip.route.url, skip.reason])).toEqual([
        ['/unlisted', 'uncovered-vary'],
        ['/unlisted', 'uncovered-vary'],
      ])
    })

    // What `compression()` leaves of an answer for a client that takes no coding.
    it('Accept-Encoding, and is sent in no coding: it is stored', async () => {
      const { app, skips } = await start(cached('/page', 'Accept-Encoding'))

      const miss = await app.request('/page', alice)
      const hit = await app.request('/page', alice)

      expect(miss.headers.get('x-cache')).toBe('MISS')
      expect(hit.headers.get('x-cache')).toBe('HIT')
      expect(hit.headers.get('vary')).toBe('Accept-Encoding')
      expect(skips).toEqual([])
    })

    it('on a line of its own after another: it is not stored', async () => {
      const { app, skips } = await start(
        new Router('/page')
          .get('/')
          .config({ cache: { ttl: 60 * Second } })
          .handler(ctx => {
            ctx.header('Vary', 'Origin').header('Vary', 'Cookie', { append: true })
            return `for ${ctx.req.header('cookie')}`
          }),
      )

      await app.request('/page', alice)
      const other = await app.request('/page', bob)

      expect(await other.text()).toBe('for user=bob')
      expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary', 'uncovered-vary'])
    })

    it.each(['before', 'after'])(
      "from an application's onSend hook added %s the cache: it is not stored",
      async order => {
        const skips: CacheSkipEvent[] = []
        const caching = HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) }))
        const speak = (ctx: IContext) => void ctx.header('Vary', 'Cookie')
        const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        if (order === 'before') {
          app.onSend(speak).use(caching)
        } else {
          app.use(caching).onSend(speak)
        }
        app.mount(cached('/page', undefined))
        close = () => app.close()
        await app.bootstrap()

        await app.request('/page', alice)
        const other = await app.request('/page', bob)

        expect(await other.text()).toBe('for user=bob')
        expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary', 'uncovered-vary'])
      },
    )

    it('on a streamed answer: it goes out whole and is not stored', async () => {
      const { app, skips } = await start(
        new Router('/page')
          .get('/')
          .config({ cache: { ttl: 60 * Second } })
          .handler(ctx => new Response(new Blob([page('Cookie')(ctx)]).stream(), { headers: { vary: 'Cookie' } })),
      )

      const own = await (await app.request('/page', alice)).text()
      const other = await (await app.request('/page', bob)).text()

      expect([own, other]).toEqual(['for user=alice', 'for user=bob'])
      expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary', 'uncovered-vary'])
    })

    it('on a public route asked with credentials: it is not stored', async () => {
      const { app, skips } = await start(
        new Router('/page')
          .get('/')
          .config({ cache: { ttl: 60 * Second, privacy: 'public' } })
          .handler(ctx => {
            ctx.header('Vary', 'Authorization')
            return `for ${ctx.req.header('authorization')}`
          }),
      )

      await app.request('/page', { headers: { authorization: 'Bearer alice' } })
      const other = await app.request('/page', { headers: { authorization: 'Bearer bob' } })

      expect(await other.text()).toBe('for Bearer bob')
      expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary', 'uncovered-vary'])
    })

    it('on an answer that revalidates the client: a 304 with its Vary, not stored', async () => {
      const { app, skips } = await start(
        new Router('/page')
          .get('/')
          .config({ cache: { ttl: 60 * Second } })
          .handler(ctx => {
            ctx.header('Vary', 'Cookie').header('ETag', '"1"')
            return 'x'
          }),
      )

      const res = await app.request('/page', { headers: { 'if-none-match': '"1"' } })
      const next = await app.request('/page')

      expect(res.status).toBe(304)
      expect(res.headers.get('vary')).toBe('Cookie')
      expect(next.headers.get('x-cache')).toBe('MISS')
      expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary', 'uncovered-vary'])
    })

    // The body of a thrown error is negotiated on Accept.
    it('on a thrown 404 the route stores: only a route that lists Accept keeps it', async () => {
      const missing = (path: string, options: CacheControlOptions) =>
        new Router(path)
          .get('/')
          .config({ cache: { ttl: 60 * Second, statusCodes: [200, 404], ...options } })
          .handler(() => {
            throw new ErrHTTPNotFound()
          })
      const { app, skips } = await start(missing('/unlisted', {}), missing('/listed', { vary: ['Accept'] }))
      const json = { headers: { accept: 'application/json' } }

      await app.request('/unlisted', json)
      const unlisted = await app.request('/unlisted', json)
      await app.request('/listed', json)
      const listed = await app.request('/listed', json)

      expect([unlisted.status, unlisted.headers.get('x-cache')]).toEqual([404, 'MISS'])
      expect([listed.status, listed.headers.get('x-cache')]).toEqual([404, 'HIT'])
      expect(skips.map(skip => [skip.route.url, skip.reason])).toEqual([
        ['/unlisted', 'uncovered-vary'],
        ['/unlisted', 'uncovered-vary'],
      ])
    })

    // The server tells every client of the version, on every route: no handler varied on it.
    it('only because another route is versioned: it is stored, and still tells clients of the version', async () => {
      const { app, skips } = await start(
        cached('/plain', undefined),
        new Router('/versioned')
          .config(version('1.0.0'))
          .get('/')
          .handler(() => 'v1'),
      )

      const miss = await app.request('/plain')
      const hit = await app.request('/plain')

      expect(miss.headers.get('vary')).toBe('Accept-Version')
      expect(hit.headers.get('x-cache')).toBe('HIT')
      expect(hit.headers.get('vary')).toBe('Accept-Version')
      expect(skips).toEqual([])
    })
  })

  // A handler that returned nothing: the server sends an empty body, and there is nothing to hash or replay.
  // Without a report the route is a miss forever, indistinguishable from a store that keeps rejecting.
  it('has no body: it goes out, is not stored, and is reported with a size of zero', async () => {
    const skips: CacheSkipEvent[] = []
    const stores: unknown[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b =>
        b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e), onStore: e => stores.push(e) }),
      ),
    )
    close = () => app.close()
    await app.bootstrap()

    const first = await app.request('/skip/empty')
    const second = await app.request('/skip/empty')

    expect(first.status).toBe(200)
    expect(await first.text()).toBe('')
    expect(first.headers.get('cache-control')).toBe('public, max-age=60')
    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(stores).toEqual([])
    expect(skips).toMatchObject([
      { route: { url: '/skip/empty' }, reason: 'empty', size: 0 },
      { route: { url: '/skip/empty' }, reason: 'empty', size: 0 },
    ])
  })

  // A request that said `no-cache` is not answered from the store, so nothing derived its key on the way in. Its
  // response is still one the store would have kept, and is reported under the key it would have been kept by.
  it('is reported under its key when the request bypassed the read', async () => {
    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e) })),
    )
    close = () => app.close()
    await app.bootstrap()

    for (const path of ['/skip/cookie', '/skip/empty']) {
      await app.request(path)
      const bypassed = await app.request(path, { headers: { 'cache-control': 'no-cache' } })
      expect(bypassed.headers.get('x-cache')).toBe('BYPASS')
    }

    expect(skips.map(skip => skip.reason)).toEqual(['set-cookie', 'set-cookie', 'empty', 'empty'])
    expect(skips[1].key).toBe(skips[0].key)
    expect(skips[3].key).toBe(skips[2].key)
  })

  // A size is a count of bytes. Text such as '1MB' was one before sizes were counts; one left behind fails loudly.
  it.each([1.5, -1, Number.NaN, '1MB'])('refuses the maxEntrySize %o at start-up', async size => {
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).maxEntrySize(size as number)),
    )
    close = () => app.close()

    const failed = app.bootstrap()

    await expect(failed).rejects.toThrow(ErrConfiguration)
    await expect(failed).rejects.toThrow(
      `Cannot install HTTP caching: maxEntrySize must be a whole number of bytes such as 1 * MiB, got "${size}"`,
    )
  })

  it('stores a payload of exactly maxEntrySize and leaves out one a byte larger', async () => {
    const skips: CacheSkipEvent[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b =>
        b
          .store(new MemoryHTTPCacheStore())
          .maxEntrySize(20)
          .observer({ onSkip: e => skips.push(e) }),
      ),
    )
    close = () => app.close()
    await app.bootstrap()

    // `/skip/small` answers 20 bytes.
    await app.request('/skip/small')
    expect((await app.request('/skip/small')).headers.get('x-cache')).toBe('HIT')
    expect(skips).toEqual([])

    await app.close()
    const tighter = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b =>
        b
          .store(new MemoryHTTPCacheStore())
          .maxEntrySize(19)
          .observer({ onSkip: e => skips.push(e) }),
      ),
    )
    close = () => tighter.close()
    await tighter.bootstrap()

    await tighter.request('/skip/small')
    expect((await tighter.request('/skip/small')).headers.get('x-cache')).toBe('MISS')
    expect(skips).toMatchObject([
      { reason: 'entry-too-large', size: 20 },
      { reason: 'entry-too-large', size: 20 },
    ])
  })
})

/**
 * A store that is down is a cache that is off, not an application that is down: every request used to answer
 * 500, the mutation that had already gone through included.
 */
describe('a store that rejects', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  class DownStore implements HTTPCacheStore {
    readonly inner = new MemoryHTTPCacheStore()
    failGet = false
    failPut = false
    failEvict = false

    async get(key: string, options?: HTTPCacheGetOptions) {
      if (this.failGet) {
        throw new Error('store down')
      }
      return this.inner.get(key, options)
    }
    async put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions) {
      if (this.failPut) {
        throw new Error('store down')
      }
      return this.inner.put(key, entry, options)
    }
    async evictByTag() {
      if (this.failEvict) {
        throw new Error('store down')
      }
    }
  }

  @Controller('/store-down')
  class StoreDownController {
    @CacheControl({ ttl: 60 * Second, tags: ['pets'] })
    @Get('/data')
    data() {
      return { ok: true }
    }

    @CacheInvalidate({ tags: ['pets', 'catalogue'] })
    @Status(201)
    @Post('/data')
    create() {
      return { created: true }
    }
  }
  void [StoreDownController]

  it('answers the request without the cache, and tells the observer which call failed', async () => {
    const store = new DownStore()
    const errors: CacheErrorEvent[] = []
    const stored: unknown[] = []
    const invalidated: unknown[] = []
    const observer: CacheObserver = {
      onError: event => errors.push(event),
      onStore: event => stored.push(event),
      onInvalidate: event => invalidated.push(event),
    }

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(store).observer(observer)))
    close = () => app.close()
    await app.bootstrap()

    store.failPut = true
    const written = await app.request('/store-down/data')
    expect(written.status).toBe(200)
    expect(await written.json()).toEqual({ ok: true })

    store.failGet = true
    const read = await app.request('/store-down/data')
    expect(read.status).toBe(200)
    expect(read.headers.get('x-cache')).toBe('MISS')
    expect(await read.json()).toEqual({ ok: true })

    store.failEvict = true
    const mutated = await app.request('/store-down/data', { method: 'POST' })
    expect(mutated.status).toBe(201)
    expect(await mutated.json()).toEqual({ created: true })

    expect(errors.map(event => event.operation)).toEqual(['put', 'get', 'evict'])
    // What the application needs to evict again once the store is back.
    expect(errors.map(event => event.tags)).toEqual([undefined, undefined, ['pets', 'catalogue']])
    expect((errors[0].error as Error).message).toBe('store down')
    // An event says what happened: a write and an eviction that rejected did not.
    expect(stored).toEqual([])
    expect(invalidated).toEqual([])
  })

  it('logs the failure on the application logger when no observer listens for it, once', async () => {
    const store = new DownStore()
    store.failGet = true
    const log = new RecordingLogger()

    const app = createWebApplication({ adapter: node(), logger: log }).use(
      HTTPCaching(b => b.store(store).observer({ onHit() {} })),
    )
    close = () => app.close()
    await app.bootstrap()

    await app.request('/store-down/data')
    await app.request('/store-down/data')

    const reports = log.written.filter(w => String(w.args[1]).includes('Cache store "get" failed'))
    expect(reports).toHaveLength(1)
    expect(reports[0].severity).toBe('error')
    expect(reports[0].bindings).not.toHaveProperty('reqId')
  })

  it('leaves the report to an observer that listens for failures', async () => {
    const store = new DownStore()
    store.failGet = true
    const log = new RecordingLogger()
    const errors: CacheErrorEvent[] = []

    const app = createWebApplication({ adapter: node(), logger: log }).use(
      HTTPCaching(b => b.store(store).observer({ onError: event => errors.push(event) })),
    )
    close = () => app.close()
    await app.bootstrap()

    await app.request('/store-down/data')

    expect(errors).toHaveLength(1)
    expect(log.written.filter(w => String(w.args[1]).includes('Cache store'))).toEqual([])
  })
})

/**
 * A store that rejects costs the cache. One that never answers — a client queueing commands while its server is
 * gone — would cost every request on a cached route, unless the wait is bounded.
 */
describe('a store that never answers', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  const never = new Promise<never>(() => {})

  class HungStore implements HTTPCacheStore {
    get(): Promise<HTTPCacheRead> {
      return never
    }
    put(): Promise<void> {
      return never
    }
    evictByTag(): Promise<void> {
      return never
    }
  }

  @Controller('/store-hung')
  class StoreHungController {
    @CacheControl({ ttl: 60 * Second, tags: ['pets'] })
    @Get('/data')
    data() {
      return { ok: true }
    }

    @CacheInvalidate({ tags: ['pets'] })
    @Post('/data')
    create() {
      return { created: true }
    }
  }
  void [StoreHungController]

  it('gives up on each store call after storeTimeout, and reports it like a failure', async () => {
    const errors: CacheErrorEvent[] = []
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b =>
        b
          .store(new HungStore())
          .storeTimeout(20 * Millisecond)
          .observer({ onError: event => errors.push(event) }),
      ),
    )
    close = () => app.close()
    await app.bootstrap()

    const read = await app.request('/store-hung/data')
    const evicted = await app.request('/store-hung/data', { method: 'POST' })

    expect(read.status).toBe(200)
    expect(read.headers.get('x-cache')).toBe('MISS')
    expect(await read.json()).toEqual({ ok: true })
    expect(evicted.status).toBe(200)

    expect(errors.map(event => event.operation)).toEqual(['get', 'evict'])
    for (const event of errors) {
      expect(event.error).toBeInstanceOf(ErrCacheStoreTimeout)
    }
    expect((errors[0].error as ErrCacheStoreTimeout).code).toBe('ERR_CACHE_STORE_TIMEOUT')
    expect((errors[0].error as Error).message).toBe('Cannot wait for the cache store: "get" did not settle within 20ms')
  })

  it.each([0, -1, 'soon', Number.NaN])('refuses a storeTimeout of %s', async value => {
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).storeTimeout(value as number)),
    )
    close = () => app.close()

    await expect(app.bootstrap()).rejects.toThrow(/storeTimeout must be a positive duration/)
  })

  it('refuses a storeTimeout longer than a timer can wait', async () => {
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).storeTimeout(MAX_TIMER_DELAY + 1)),
    )
    close = () => app.close()

    const failure = await app.bootstrap().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
    expect((failure as ErrConfiguration).message).toContain(
      'Cannot install HTTP caching: storeTimeout must be a positive duration of at most 24d20h31m23.647s such as 250 * Millisecond, got "24d20h31m23.648s"',
    )
  })

  it('accepts a storeTimeout of exactly the longest a timer can wait', async () => {
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).storeTimeout(MAX_TIMER_DELAY)),
    )
    close = () => app.close()

    await expect(app.bootstrap()).resolves.toBeUndefined()
  })
})

/**
 * The hooks are not the only writer a store may have: an application can fill it ahead of traffic. Such an
 * entry carries no `storedAt`, and is served as one that was just stored.
 */
describe('an entry the application put in the store itself', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  it('is served as a hit, with an age of zero', async () => {
    let calls = 0
    const store = new MemoryHTTPCacheStore()

    @Controller('/store-warm')
    class WarmStoreController {
      @CacheControl({ ttl: 60 * Second, key: () => 'store-warm' })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [WarmStoreController]

    await store.put(
      'store-warm',
      { payload: '{"warm":true}', statusCode: 200, headers: { 'content-type': 'application/json' } },
      { ttl: 60 * Second },
    )

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(store)))
    close = () => app.close()
    await app.bootstrap()
    const res = await app.request('/store-warm/data')

    expect(res.headers.get('x-cache')).toBe('HIT')
    expect(res.headers.get('age')).toBe('0')
    expect(await res.json()).toEqual({ warm: true })
    expect(calls).toBe(0)
  })

  // An entry written before the route stored only what its key covers, or under a key that leaves the coding out.
  it('is served only in a content coding the request accepts, under the default key or a key function', async () => {
    let calls = 0
    const misses: CacheMissEvent[] = []
    const store = new MemoryHTTPCacheStore()
    const coded = {
      payload: gzipSync('{"warm":true}'),
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    }

    @Controller('/store-coded')
    class CodedStoreController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/default')
      byDefault() {
        return { n: ++calls }
      }

      @CacheControl({ ttl: 60 * Second, key: () => 'store-coded' })
      @Get('/keyed')
      keyed() {
        return { n: ++calls }
      }
    }
    void [CodedStoreController]

    // Header names as the application wrote them.
    await store.put(
      'store-coded',
      { ...coded, headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' } },
      { ttl: 60 * Second },
    )
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(store).observer({ onMiss: event => misses.push(event) })),
    )
    close = () => app.close()
    await app.bootstrap()

    await app.request('/store-coded/default')
    await store.put(misses[0]!.key, coded, { ttl: 60 * Second })
    const gzip = await app.request('/store-coded/default', { headers: { 'accept-encoding': 'gzip' } })
    const lowered = await app.request('/store-coded/default', {
      headers: { 'accept-encoding': 'gzip;q=0.5, identity' },
    })
    const identity = await app.request('/store-coded/default', { headers: { 'accept-encoding': 'identity' } })
    const keyed = await app.request('/store-coded/keyed', { headers: { 'accept-encoding': 'identity' } })

    expect(gzip.headers.get('x-cache')).toBe('HIT')
    expect(gzip.headers.get('content-encoding')).toBe('gzip')
    expect(lowered.headers.get('x-cache')).toBe('HIT')
    expect(identity.headers.get('x-cache')).toBe('MISS')
    expect(identity.headers.get('content-encoding')).toBe(null)
    expect(await identity.json()).toEqual({ n: 2 })
    expect(keyed.headers.get('x-cache')).toBe('MISS')
    expect(await keyed.json()).toEqual({ n: 3 })
    expect(misses.map(event => event.reason)).toEqual(['absent', 'unacceptable-coding', 'unacceptable-coding'])
  })
  // A key that varies on Accept-Encoding records the header, not the coding of what was stored under it.
  it('is served only in a content coding the request accepts, under a default key that varies on it', async () => {
    let calls = 0
    const misses: CacheMissEvent[] = []
    const store = new MemoryHTTPCacheStore()

    @Controller('/store-varied')
    class VariedStoreController {
      @CacheControl({ ttl: 60 * Second, vary: ['Accept-Encoding'] })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [VariedStoreController]

    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(store).observer({ onMiss: event => misses.push(event) })),
    )
    close = () => app.close()
    await app.bootstrap()

    const headers = { 'accept-encoding': 'identity' }
    await app.request('/store-varied/data', { headers })
    await store.put(
      misses[0]!.key,
      {
        payload: gzipSync('{"warm":true}'),
        statusCode: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      },
      { ttl: 60 * Second },
    )
    const cacheOnly = await app.request('/store-varied/data', {
      headers: { ...headers, 'cache-control': 'only-if-cached' },
    })
    const identity = await app.request('/store-varied/data', { headers })

    expect(cacheOnly.status).toBe(504)
    expect(cacheOnly.headers.get('content-encoding')).toBe(null)
    expect(identity.headers.get('x-cache')).toBe('MISS')
    expect(identity.headers.get('content-encoding')).toBe(null)
    expect(await identity.json()).toEqual({ n: 2 })
    expect(misses.map(event => event.reason)).toEqual(['absent', 'only-if-cached', 'unacceptable-coding'])
  })
  // The longest header the compressor reads is read whole here too: the entry the compressor would code is a hit.
  it('is served to a request of 32 Accept-Encoding entries that takes its coding, for the store alone', async () => {
    const store = new MemoryHTTPCacheStore()

    @Controller('/store-wide')
    class WideStoreController {
      @CacheControl({ ttl: 60 * Second, key: () => 'store-wide' })
      @Get('/data')
      data() {
        return { fresh: true }
      }
    }
    void [WideStoreController]

    await store.put(
      'store-wide',
      {
        payload: gzipSync('{"warm":true}'),
        statusCode: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      },
      { ttl: 60 * Second },
    )
    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(store)))
    close = () => app.close()
    await app.bootstrap()

    const header = [...Array.from({ length: 31 }, (_, i) => `x-${i}`), 'gzip'].join(', ')
    const res = await app.request('/store-wide/data', {
      headers: { 'accept-encoding': header, 'cache-control': 'only-if-cached' },
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('x-cache')).toBe('HIT')
    expect(res.headers.get('content-encoding')).toBe('gzip')
  })

  @Controller('/store-lines')
  class LinesStoreController {
    @CacheControl({ ttl: 60 * Second, key: () => 'store-lines' })
    @Get('/data')
    data() {
      return { fresh: true }
    }
  }
  void [LinesStoreController]

  // A coding stored as several field lines is read as their list, and each one must be accepted: a request that names
  // no coding takes identity alone. Each case gets its own store, so a miss cannot replace the entry for the next.
  it.each([
    ['gzip, br', 'HIT'],
    ['gzip', 'MISS'],
    ['br', 'MISS'],
    [undefined, 'MISS'],
  ] as const)('stored in gzip then br, answers Accept-Encoding %j with %s', async (acceptEncoding, cache) => {
    const store = new MemoryHTTPCacheStore()

    await store.put(
      'store-lines',
      {
        payload: brotliCompressSync(gzipSync('{"warm":true}')),
        statusCode: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': ['gzip', 'br'] },
      },
      { ttl: 60 * Second },
    )
    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(store)))
    close = () => app.close()
    await app.bootstrap()

    const res = await app.request(
      '/store-lines/data',
      acceptEncoding === undefined ? {} : { headers: { 'accept-encoding': acceptEncoding } },
    )

    expect(res.headers.get('x-cache')).toBe(cache)
    if (cache === 'MISS') {
      expect(await res.json()).toEqual({ fresh: true })
    }
  })
})

// `MemoryHTTPCacheStore` runs on a caller's `LRUCache` as given, `allowStale` included: what the store hands
// back is checked against the route's ttl rather than believed.
describe('a store that hands back an entry past the route ttl', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  it('is treated as a miss', async () => {
    let calls = 0
    const misses: CacheMissEvent[] = []
    const lru = new LRUCache<string, MemoryHTTPCacheRecord>({ max: 10, allowStale: true, noDeleteOnStaleGet: true })

    @Controller('/store-stale')
    class StaleStoreController {
      @CacheControl({ ttl: 1 * Second })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [StaleStoreController]

    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore(lru)).observer({ onMiss: event => misses.push(event) })),
    )
    close = () => app.close()
    await app.bootstrap()

    // `allowStale` hands the entry back whatever its age, so the clock the cache reads is the only one to move.
    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/store-stale/data')
    vi.setSystemTime(Date.now() + 2100)
    const res = await app.request('/store-stale/data')

    expect(await res.json()).toEqual({ n: 2 })
    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(misses.map(event => event.reason)).toEqual(['absent', 'expired'])
  })
})
