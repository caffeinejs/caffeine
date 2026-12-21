import {
  $p,
  Args,
  Controller,
  Get,
  Head,
  Header,
  Post,
  Principal,
  Status,
  type IContext,
  createWebApplication,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { MemoryHTTPCacheStore } from '../../store/memory/index.js'
import {
  CacheControl,
  HTTPCaching,
  type CacheBypassEvent,
  type CacheObserver,
  type CacheSkipEvent,
  type CacheStoreEvent,
} from '../index.js'

/**
 * What a client, or a cache between it and the server, is told about a response — and what a hit replays. Each
 * case is a response the cache used to mislabel or misreport.
 */
describe('what the cache says about a response', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  // A negative answer is cacheable when the route says so, and it stays the answer it was.
  it('replays a stored 404 as a 404', async () => {
    @Controller('/resp-status')
    class StatusController {
      @CacheControl({ ttl: 60 * Second, statusCodes: [200, 404] })
      @Status(404)
      @Get('/missing')
      missing() {
        return { error: 'nope' }
      }
    }
    void [StatusController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-status/missing')
    const hit = await app.request('/resp-status/missing')

    expect(miss.status).toBe(404)
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.status).toBe(404)

    // RFC 9110 §13.2.1: a precondition is ignored where the answer is not a 2xx.
    const conditional = await app.request('/resp-status/missing', {
      headers: { 'if-none-match': hit.headers.get('etag') ?? '*' },
    })
    expect(conditional.status).toBe(404)
  })

  // The store hook ran over the answer the failure took back, and runs again over the error's: the entry it stored stays.
  it('keeps the stored entry when a later onSend hook fails', async () => {
    @Controller('/resp-failed-send')
    class FailedSendController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/')
      get() {
        return { ok: true }
      }
    }
    void [FailedSendController]

    let failed = false
    const app = createWebApplication({ adapter: node() })
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
      .use(({ server }) => {
        server.onRoute(route => {
          route.onSend(() => {
            if (!failed) {
              failed = true
              throw new Error('send')
            }
          })
        })
      })
    close = () => app.close()
    await app.bootstrap()

    expect((await app.request('/resp-failed-send')).status).toBe(500)
    const next = await app.request('/resp-failed-send')

    expect(next.status).toBe(200)
    expect(next.headers.get('x-cache')).toBe('HIT')
  })

  // An error marked `public, max-age=60` is an error a CDN keeps serving after the fault is fixed.
  it('says nothing permissive about a response the route does not cache', async () => {
    @Controller('/resp-noncacheable')
    @CacheControl({ ttl: 60 * Second })
    class NonCacheableController {
      @Get('/boom')
      boom() {
        throw new Error('boom')
      }

      @Post('/create')
      create() {
        return { created: true }
      }

      @Get('/ok')
      ok() {
        return { ok: true }
      }
    }
    void [NonCacheableController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const failed = await app.request('/resp-noncacheable/boom')
    expect(failed.status).toBe(500)
    expect(failed.headers.get('cache-control')).toBeNull()
    expect(failed.headers.get('etag')).toBeNull()

    const gateway = await app.request('/resp-noncacheable/ok', { headers: { 'cache-control': 'only-if-cached' } })
    expect(gateway.status).toBe(504)
    expect(gateway.headers.get('cache-control')).toBeNull()

    expect((await app.request('/resp-noncacheable/create', { method: 'POST' })).headers.get('cache-control')).toBeNull()
    expect((await app.request('/resp-noncacheable/ok')).headers.get('cache-control')).toBe('public, max-age=60')
  })

  it('keeps no-store on the error of a route that stores nothing', async () => {
    @Controller('/resp-nostore')
    class NoStoreController {
      @CacheControl({ noStore: true })
      @Get('/boom')
      boom() {
        throw new Error('boom')
      }
    }
    void [NoStoreController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const failed = await app.request('/resp-nostore/boom')

    expect(failed.status).toBe(500)
    expect(failed.headers.get('cache-control')).toBe('no-store')
  })

  // `noStore` is the restrictive form, like `@CacheControl(false)`: a handler does not get to loosen it.
  it('says no-store over a Cache-Control the handler wrote, on a route that stores nothing', async () => {
    @Controller('/resp-nostore-handler')
    class NoStoreOverHandlerController {
      @CacheControl({ noStore: true })
      @Header('Cache-Control', 'public, max-age=600')
      @Get('/ok')
      ok() {
        return { ok: true }
      }

      @CacheControl({ noStore: true })
      @Header('Cache-Control', 'public, max-age=600')
      @Status(404)
      @Get('/missing')
      missing() {
        return { error: 'nope' }
      }
    }
    void [NoStoreOverHandlerController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const ok = await app.request('/resp-nostore-handler/ok')
    const missing = await app.request('/resp-nostore-handler/missing')

    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect(missing.status).toBe(404)
    expect(missing.headers.get('cache-control')).toBe('no-store')
  })

  // The handler knows this response is one client's. The route's policy does not get to publish it.
  it('leaves a Cache-Control the handler wrote as written, and does not store that response', async () => {
    let calls = 0

    @Controller('/resp-handler-cc')
    class HandlerDecidesController {
      @CacheControl({ ttl: 60 * Second })
      @Header('Cache-Control', 'private, no-store')
      @Get('/secret')
      secret() {
        return { n: ++calls }
      }
    }
    void [HandlerDecidesController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const first = await app.request('/resp-handler-cc/secret')
    const second = await app.request('/resp-handler-cc/secret')

    expect(first.headers.get('cache-control')).toBe('private, no-store')
    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(await second.json()).toEqual({ n: 2 })
  })

  it('keeps the validators the handler set, stores them, and revalidates against them', async () => {
    @Controller('/resp-handler-validators')
    class HandlerValidatorsController {
      @CacheControl({ ttl: 60 * Second })
      @Header('ETag', '"v42"')
      @Header('Last-Modified', 'Mon, 01 Jan 2024 00:00:00 GMT')
      @Get('/doc')
      doc() {
        return { version: 42 }
      }
    }
    void [HandlerValidatorsController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-handler-validators/doc')
    expect(miss.headers.get('etag')).toBe('"v42"')
    expect(miss.headers.get('last-modified')).toBe('Mon, 01 Jan 2024 00:00:00 GMT')

    const hit = await app.request('/resp-handler-validators/doc')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('etag')).toBe('"v42"')

    const revalidated = await app.request('/resp-handler-validators/doc', { headers: { 'if-none-match': '"v42"' } })
    expect(revalidated.status).toBe(304)
  })

  // A hit is the response the handler produced, not an abridged one: pagination totals, a language, a filename.
  it('replays the headers of the stored response', async () => {
    @Controller('/resp-headers')
    class HeadersController {
      @CacheControl({ ttl: 60 * Second })
      @Header('X-Total-Count', '42')
      @Header('Content-Language', 'en')
      @Get('/list')
      list() {
        return [1, 2, 3]
      }
    }
    void [HeadersController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-headers/list')
    const hit = await app.request('/resp-headers/list')

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('x-total-count')).toBe('42')
    expect(hit.headers.get('content-language')).toBe('en')
    expect(hit.headers.get('content-type')).toBe(miss.headers.get('content-type'))
  })

  // A response that sets a cookie is usually one client's: the request that starts a session is not yet
  // authenticated, so nothing else would keep its body out of the shared store.
  it('does not store a response that sets a cookie', async () => {
    let calls = 0

    @Controller('/resp-cookie')
    class CookieController {
      @CacheControl({ ttl: 60 * Second })
      @Header('Set-Cookie', 'session=1')
      @Get('/start')
      start() {
        return { n: ++calls }
      }
    }
    void [CookieController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    await app.request('/resp-cookie/start')
    const second = await app.request('/resp-cookie/start')

    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(second.headers.get('set-cookie')).toBe('session=1')
    expect(await second.json()).toEqual({ n: 2 })
  })

  // The cookie a handler sets is written by the server's cookie step, ahead of every `onSend` hook, the route hook that
  // decides whether to store included: the response is seen to set a cookie, as one with a declared header is.
  it('does not store a response whose handler set a cookie', async () => {
    let calls = 0

    @Controller('/resp-ctx-cookie')
    class ContextCookieController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/start')
      @Args([$p.context()])
      start(ctx: IContext) {
        ctx.cookie('session', String(++calls))
        return { n: calls }
      }
    }
    void [ContextCookieController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    await app.request('/resp-ctx-cookie/start')
    const second = await app.request('/resp-ctx-cookie/start')

    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(second.headers.get('set-cookie')).toBe('session=2; Path=/; SameSite=Lax')
    expect(await second.json()).toEqual({ n: 2 })
  })

  // `public` is the route saying the body is everyone's. The cookie still is not: it never goes to the store.
  it('stores it on a route that declares itself public, and never replays the cookie', async () => {
    @Controller('/resp-cookie-public')
    class PublicCookieController {
      @CacheControl({ ttl: 60 * Second, privacy: 'public' })
      @Header('Set-Cookie', 'visit=1')
      @Get('/list')
      list() {
        return [1, 2, 3]
      }
    }
    void [PublicCookieController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-cookie-public/list')
    const hit = await app.request('/resp-cookie-public/list')

    expect(miss.headers.get('set-cookie')).toBe('visit=1')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('set-cookie')).toBeNull()
  })

  // `storeIdentified` lets the route keep the response of an identified client, not one that starts a session: only
  // `public` says the cookie's response is everyone's.
  it('does not store a response that sets a cookie on a route with storeIdentified', async () => {
    let calls = 0

    @Controller('/resp-cookie-identified')
    class IdentifiedCookieController {
      @CacheControl({ ttl: 60 * Second, storeIdentified: true })
      @Header('Set-Cookie', 'session=1')
      @Get('/start')
      start() {
        return { n: ++calls }
      }
    }
    void [IdentifiedCookieController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const first = await app.request('/resp-cookie-identified/start')
    const second = await app.request('/resp-cookie-identified/start')

    expect(first.headers.get('x-cache')).toBe('MISS')
    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(await first.json()).toEqual({ n: 1 })
    expect(await second.json()).toEqual({ n: 2 })
  })

  // CORS answers each request for its own origin: what it set for this one outranks what was stored with another.
  it('does not replace a header an earlier hook set for this request, and merges Vary', async () => {
    @Controller('/resp-vary')
    class VaryController {
      @CacheControl({ ttl: 60 * Second, vary: ['Accept-Language'] })
      @Get('/page')
      page() {
        return { ok: true }
      }
    }
    void [VaryController]

    const app = createWebApplication({ adapter: node() })
      .onRequest(ctx => {
        ctx.header('Vary', 'Origin')
        ctx.header('Access-Control-Allow-Origin', String(ctx.req.header('origin')))
      })
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-vary/page', { headers: { origin: 'https://a.example' } })
    expect(miss.headers.get('vary')).toBe('Origin, Accept-Language')

    const hit = await app.request('/resp-vary/page', { headers: { origin: 'https://b.example' } })
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('vary')).toBe('Origin, Accept-Language')
    expect(hit.headers.get('access-control-allow-origin')).toBe('https://b.example')
  })

  // RFC 9110 §8.6: a HEAD may carry Content-Length only if it is the one the GET would carry.
  it('gives a HEAD hit the Content-Length of the GET, and no body', async () => {
    @Controller('/resp-head')
    class HeadController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { value: 'x'.repeat(100) }
      }
    }
    void [HeadController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const get = await app.request('/resp-head/data')
    const miss = await app.request('/resp-head/data', { method: 'HEAD' })
    const head = await app.request('/resp-head/data', { method: 'HEAD' })

    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(head.headers.get('x-cache')).toBe('HIT')
    expect(head.headers.get('content-length')).toBe(get.headers.get('content-length'))
    expect(Number(head.headers.get('content-length'))).toBeGreaterThan(100)
    expect(await head.text()).toBe('')
  })

  // RFC 9110 §9.3.2: a HEAD carries the fields its GET would. The server drops the body after the cache's hook, so the
  // HEAD the handler answers is hashed from the same body as the GET.
  it('gives a HEAD the ETag its GET gets, when the handler answers it', async () => {
    @Controller('/resp-head-etag')
    class HeadETagController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return { value: 'x' }
      }
    }
    void [HeadETagController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const head = await app.request('/resp-head-etag/data', { method: 'HEAD' })
    const get = await app.request('/resp-head-etag/data')

    expect(head.headers.get('x-cache')).toBe('MISS')
    expect(head.headers.get('etag')).toMatch(/^"[0-9a-f]{16}"$/)
    expect(head.headers.get('etag')).toBe(get.headers.get('etag'))
  })

  // A HEAD is stored apart from the GET: the response of a route's own HEAD handler never answers a GET.
  it('stores the response to a HEAD apart from the GET, so a GET is never answered with it', async () => {
    @CacheControl({ ttl: 60 * Second })
    @Controller('/resp-head-own')
    class OwnHeadController {
      @Head('/data')
      head() {
        return ''
      }

      @Get('/data')
      data() {
        return 'the body'
      }
    }
    void [OwnHeadController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-head-own/data', { method: 'HEAD' })
    const hit = await app.request('/resp-head-own/data', { method: 'HEAD' })
    const getMiss = await app.request('/resp-head-own/data')
    const getHit = await app.request('/resp-head-own/data')
    const headHit = await app.request('/resp-head-own/data', { method: 'HEAD' })

    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(miss.headers.get('cache-control')).toBe('public, max-age=60')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(getMiss.headers.get('x-cache')).toBe('MISS')
    expect(await getMiss.text()).toBe('the body')
    expect(getHit.headers.get('x-cache')).toBe('HIT')
    expect(await getHit.text()).toBe('the body')
    expect(headHit.headers.get('x-cache')).toBe('HIT')
    expect(await headHit.text()).toBe('')
  })

  // The length and the headers a HEAD handler declares are what its hit repeats, whether it returns an empty body or
  // nothing.
  it('replays the length and the headers of a HEAD handler that returns no body', async () => {
    const runs = { empty: 0, nothing: 0 }

    @CacheControl({ ttl: 60 * Second })
    @Controller('/resp-head-declared')
    class DeclaredHeadController {
      @Header('Content-Length', '1234')
      @Header('X-Custom', 'declared')
      @Head('/empty')
      empty() {
        runs.empty++
        return ''
      }

      @Header('Content-Length', '1234')
      @Header('X-Custom', 'declared')
      @Head('/nothing')
      nothing() {
        runs.nothing++
      }
    }
    void [DeclaredHeadController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    for (const name of ['empty', 'nothing'] as const) {
      const miss = await app.request(`/resp-head-declared/${name}`, { method: 'HEAD' })
      const hit = await app.request(`/resp-head-declared/${name}`, { method: 'HEAD' })

      expect(miss.headers.get('x-cache')).toBe('MISS')
      expect(hit.headers.get('x-cache')).toBe('HIT')
      expect(hit.status).toBe(200)
      expect(hit.headers.get('content-length')).toBe('1234')
      expect(hit.headers.get('x-custom')).toBe('declared')
      expect(runs[name]).toBe(1)
    }
  })

  it('stores a HEAD with no body, reports no skip, and replays no length when the handler declares none', async () => {
    const skips: CacheSkipEvent[] = []
    const stores: CacheStoreEvent[] = []

    @CacheControl({ ttl: 60 * Second })
    @Controller('/resp-head-no-length')
    class NoLengthHeadController {
      @Head('/data')
      head() {}
    }
    void [NoLengthHeadController]

    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b =>
        b.store(new MemoryHTTPCacheStore()).observer({ onSkip: e => skips.push(e), onStore: e => stores.push(e) }),
      ),
    )
    close = () => app.close()
    await app.bootstrap()

    await app.request('/resp-head-no-length/data', { method: 'HEAD' })
    const hit = await app.request('/resp-head-no-length/data', { method: 'HEAD' })

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('content-length')).toBeNull()
    expect(skips).toEqual([])
    expect(stores.map(event => event.size)).toEqual([0])
  })

  // The hooks that run after the cache are handed what the handler returned, on a hit as on a miss.
  it('replays the empty body of a GET as an empty body, not as none', async () => {
    const payloads: unknown[] = []

    @Controller('/resp-blank')
    class BlankController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      data() {
        return ''
      }
    }
    void [BlankController]

    const app = createWebApplication({ adapter: node() })
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
      .onSend((_ctx, payload) => {
        payloads.push(payload)
      })
    close = () => app.close()
    await app.bootstrap()

    await app.request('/resp-blank/data')
    const hit = await app.request('/resp-blank/data')

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(payloads).toEqual(['', ''])
  })

  it('generates no ETag for a HEAD handler with an empty body, and keeps the one the handler sets', async () => {
    @CacheControl({ ttl: 60 * Second })
    @Controller('/resp-head-etag-none')
    class EmptyHeadController {
      @Head('/plain')
      plain() {
        return ''
      }

      @Header('ETag', '"own"')
      @Head('/tagged')
      tagged() {
        return ''
      }
    }
    void [EmptyHeadController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-head-etag-none/plain', { method: 'HEAD' })
    const hit = await app.request('/resp-head-etag-none/plain', { method: 'HEAD' })
    expect(miss.headers.get('etag')).toBeNull()
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('etag')).toBeNull()

    const taggedMiss = await app.request('/resp-head-etag-none/tagged', { method: 'HEAD' })
    const taggedHit = await app.request('/resp-head-etag-none/tagged', { method: 'HEAD' })
    const revalidated = await app.request('/resp-head-etag-none/tagged', {
      method: 'HEAD',
      headers: { 'if-none-match': '"own"' },
    })
    expect(taggedMiss.headers.get('etag')).toBe('"own"')
    expect(taggedHit.headers.get('etag')).toBe('"own"')
    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('x-cache')).toBe('HIT')
  })

  // A miss that may be stored asks the handler for the whole response, so the validators are withheld from it until the
  // cache answers them.
  it('withholds the validators of a HEAD that misses from the handler, and stores the response', async () => {
    const seenByHandler: (string | undefined)[] = []

    @Controller('/resp-head-validators')
    class HeadValidatorsController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/data')
      @Args([$p.context()])
      data(ctx: IContext) {
        seenByHandler.push(ctx.req.header('if-none-match'))
        return { value: 'x' }
      }
    }
    void [HeadValidatorsController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const miss = await app.request('/resp-head-validators/data', {
      method: 'HEAD',
      headers: { 'if-none-match': '"other"' },
    })
    const hit = await app.request('/resp-head-validators/data', { method: 'HEAD' })

    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(seenByHandler).toEqual([undefined])
    expect(hit.headers.get('x-cache')).toBe('HIT')
  })

  // RFC 9110 §15.4.5: a 304 carries what guides a cache update, not the representation's other metadata.
  it('answers a revalidation with the validators and the policy, not the content type', async () => {
    @Controller('/resp-304')
    class NotModifiedController {
      @CacheControl({ ttl: 60 * Second, vary: ['Accept-Language'] })
      @Get('/data')
      data() {
        return { ok: true }
      }
    }
    void [NotModifiedController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const etag = (await app.request('/resp-304/data')).headers.get('etag') as string
    const res = await app.request('/resp-304/data', { headers: { 'if-none-match': etag } })

    expect(res.status).toBe(304)
    expect(res.headers.get('x-cache')).toBe('HIT')
    expect(res.headers.get('etag')).toBe(etag)
    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
    expect(res.headers.get('vary')).toBe('Accept-Language')
    expect(res.headers.get('content-type')).toBeNull()
  })

  // The other 304: nothing is stored, so the handler ran and the answer is its own response with the body taken
  // off. It keeps that response's metadata, which RFC 9110 §15.4.5 allows, and the two shapes are documented as
  // different. A length left behind would describe a body that is not there.
  it('turns a fresh response into a 304 that keeps its own headers, without a length', async () => {
    @Controller('/resp-304-fresh')
    class FreshNotModifiedController {
      @CacheControl({ vary: ['Accept-Language'] })
      @Get('/data')
      data() {
        return { ok: true }
      }
    }
    void [FreshNotModifiedController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    const etag = (await app.request('/resp-304-fresh/data')).headers.get('etag') as string
    const res = await app.request('/resp-304-fresh/data', { headers: { 'if-none-match': etag } })

    expect(res.status).toBe(304)
    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(res.headers.get('etag')).toBe(etag)
    expect(res.headers.get('vary')).toBe('Accept-Language')
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('content-length')).toBeNull()
    expect(await res.text()).toBe('')
  })
})

/**
 * A response to an identified client is that client's, whatever proved the identity. The cache used to look for
 * the `Authorization` header alone, so a session cookie's response was stored and handed to everyone.
 */
describe('a request authenticated without an Authorization header', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  function signedIn(observer?: CacheObserver) {
    return createWebApplication({ adapter: node() })
      .onRequest(ctx => {
        if (ctx.req.header('cookie')?.includes('session=')) {
          ctx.user = new Principal(true, [])
        }
      })
      .use(
        HTTPCaching(b =>
          observer ? b.store(new MemoryHTTPCacheStore()).observer(observer) : b.store(new MemoryHTTPCacheStore()),
        ),
      )
  }

  it('is answered privately, is not stored, and is not served what someone else stored', async () => {
    let calls = 0
    const bypasses: CacheBypassEvent[] = []

    @Controller('/auth-private')
    class PrivateController {
      @CacheControl({ ttl: 60 * Second })
      @Get('/me')
      me() {
        return { n: ++calls }
      }
    }
    void [PrivateController]

    const app = signedIn({ onBypass: event => bypasses.push(event) })
    close = () => app.close()
    await app.bootstrap()

    const alice = await app.request('/auth-private/me', { headers: { cookie: 'session=alice' } })
    expect(alice.headers.get('cache-control')).toBe('private, max-age=60')
    expect(alice.headers.get('x-cache')).toBe('BYPASS')

    const bob = await app.request('/auth-private/me', { headers: { cookie: 'session=bob' } })
    expect(await bob.json()).toEqual({ n: 2 })

    // Nothing of theirs reached the store: an anonymous request misses.
    const anonymous = await app.request('/auth-private/me')
    expect(anonymous.headers.get('x-cache')).toBe('MISS')
    expect(bypasses.map(event => event.reason)).toEqual(['authenticated', 'authenticated'])
  })

  it('is cached like any other on a route that declares itself public', async () => {
    let calls = 0

    @Controller('/auth-public')
    class PublicController {
      @CacheControl({ ttl: 60 * Second, privacy: 'public' })
      @Get('/catalog')
      catalog() {
        return { n: ++calls }
      }
    }
    void [PublicController]

    const app = signedIn()
    close = () => app.close()
    await app.bootstrap()

    await app.request('/auth-public/catalog', { headers: { cookie: 'session=alice' } })
    const second = await app.request('/auth-public/catalog', { headers: { cookie: 'session=bob' } })

    expect(second.headers.get('x-cache')).toBe('HIT')
    expect(calls).toBe(1)
  })
})
