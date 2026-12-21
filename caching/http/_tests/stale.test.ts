import { $p, Args, Controller, Get, Head, Header, type IContext, Router, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MemoryHTTPCacheStore } from '../../store/memory/index.js'
import {
  CacheControl,
  HTTPCaching,
  type CacheHitEvent,
  type CacheMissEvent,
  type CacheStaleIfErrorEvent,
  type CacheStoreEvent,
  type HTTPCacheEntry,
  type HTTPCacheGetOptions,
  type HTTPCachePutOptions,
  type HTTPCacheStore,
} from '../index.js'
import { WatchedStore, counter, gate, turn } from '../latch.testkit.js'

class Recording {
  readonly hits: CacheHitEvent[] = []
  readonly misses: CacheMissEvent[] = []
  readonly stores: CacheStoreEvent[] = []
  readonly rescues: CacheStaleIfErrorEvent[] = []
  readonly observer = {
    onHit: (event: CacheHitEvent) => this.hits.push(event),
    onMiss: (event: CacheMissEvent) => this.misses.push(event),
    onStore: (event: CacheStoreEvent) => this.stores.push(event),
    onStaleIfError: (event: CacheStaleIfErrorEvent) => this.rescues.push(event),
  }
}

/** Keeps what `put` was asked to keep the entry for. */
class RetentionSpy implements HTTPCacheStore {
  readonly inner = new MemoryHTTPCacheStore()
  readonly retentions: unknown[] = []
  get(key: string, options?: HTTPCacheGetOptions) {
    return this.inner.get(key, options)
  }
  put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions) {
    this.retentions.push(options.ttl)
    return this.inner.put(key, entry, options)
  }
  evictByTag(tags: string | readonly string[]) {
    return this.inner.evictByTag(tags)
  }
}

// Only the clock the cache reads an entry's age from is moved; the store's own ttl and the flight's timer run on
// real time, and the handler never waits on a faked timer.
function age(seconds: number) {
  vi.setSystemTime(Date.now() + seconds * 1000)
}

describe('stale-while-revalidate, served by the store', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  it('serves followers the stale entry while the leader refreshes it, and marks it so', async () => {
    let calls = 0
    const g = gate()

    @Controller('/swr-followers')
    class FollowersController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second })
      @Get('/data')
      async data() {
        calls++
        if (calls > 1) {
          await g.hold()
        }
        return { n: calls }
      }
    }
    void [FollowersController]

    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/swr-followers/data')
    age(70)

    const leader = app.request('/swr-followers/data')
    await g.seen
    const follower = await app.request('/swr-followers/data')

    expect(follower.headers.get('x-cache')).toBe('STALE')
    expect(follower.headers.get('age')).toBe('70')
    expect(follower.headers.get('cache-control')).toBe('public, max-age=60, stale-while-revalidate=30')
    expect(await follower.json()).toEqual({ n: 1 })

    g.open()
    const led = await leader
    expect(led.headers.get('x-cache')).toBe('MISS')
    expect(await led.json()).toEqual({ n: 2 })

    const fresh = await app.request('/swr-followers/data')
    expect(fresh.headers.get('x-cache')).toBe('HIT')
    expect(await fresh.json()).toEqual({ n: 2 })

    expect(recording.hits.map(hit => [hit.stale, hit.coalesced])).toEqual([
      [true, false],
      [false, false],
    ])
    expect(recording.misses.map(miss => miss.reason)).toEqual(['absent', 'expired'])
  })

  it('serves nobody stale on a route without the lock: every request runs the handler', async () => {
    const runs = counter()
    const g = gate()

    @Controller('/swr-unlocked')
    class UnlockedController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second, lock: false })
      @Get('/data')
      async data() {
        runs.tick()
        if (runs.count > 1) {
          await g.hold()
        }
        return { n: runs.count }
      }
    }
    void [UnlockedController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/swr-unlocked/data')
    age(70)

    const first = app.request('/swr-unlocked/data')
    await g.seen
    const second = app.request('/swr-unlocked/data')
    // The second request is in the handler while the first is still held there.
    await runs.reached(3)
    g.open()
    const responses = await Promise.all([first, second])

    expect(responses.map(res => res.headers.get('x-cache'))).toEqual(['MISS', 'MISS'])
    expect(runs.count).toBe(3)
  })

  it('makes followers wait once the window is over, and forbids it under mustRevalidate', async () => {
    let calls = 0
    const gates = { over: gate(), forbidden: gate() }

    @Controller('/swr-limits')
    class LimitsController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second })
      @Get('/over')
      async over() {
        calls++
        if (calls > 1) {
          await gates.over.hold()
        }
        return { n: calls }
      }

      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second, mustRevalidate: true })
      @Get('/forbidden')
      async forbidden() {
        calls++
        if (calls > 1) {
          await gates.forbidden.hold()
        }
        return { n: calls }
      }
    }
    void [LimitsController]

    const spy = new RetentionSpy()
    const store = new WatchedStore(spy)
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(store).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/swr-limits/over')
    age(100)
    calls = 1
    const overLeader = app.request('/swr-limits/over')
    await gates.over.seen
    const overFollower = app.request('/swr-limits/over')
    await store.reads.reached(3)
    await turn()
    gates.over.open()
    const [, overFollowed] = await Promise.all([overLeader, overFollower])
    expect(overFollowed.headers.get('x-cache')).toBe('HIT')
    expect(recording.hits.at(-1)).toMatchObject({ coalesced: true, stale: false })

    calls = 0
    await app.request('/swr-limits/forbidden')
    age(70)
    calls = 1
    const reads = store.reads.count
    const forbiddenLeader = app.request('/swr-limits/forbidden')
    await gates.forbidden.seen
    const forbiddenFollower = app.request('/swr-limits/forbidden')
    await store.reads.reached(reads + 2)
    await turn()
    gates.forbidden.open()
    const [, forbiddenFollowed] = await Promise.all([forbiddenLeader, forbiddenFollower])
    expect(forbiddenFollowed.headers.get('x-cache')).toBe('HIT')
    expect(recording.hits.at(-1)).toMatchObject({ coalesced: true, stale: false })

    // The store keeps an entry for the freshness lifetime and the stale window; none under mustRevalidate.
    expect(spy.retentions).toEqual([90 * Second, 90 * Second, 60 * Second, 60 * Second])
  })

  it('makes followers wait from the second the window ends', async () => {
    let calls = 0
    const g = gate()

    @Controller('/swr-edge')
    class EdgeController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second })
      @Get('/data')
      async data() {
        calls++
        if (calls > 1) {
          await g.hold()
        }
        return { n: calls }
      }
    }
    void [EdgeController]

    const store = new WatchedStore()
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(store).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/swr-edge/data')
    age(90)

    const leader = app.request('/swr-edge/data')
    await g.seen
    const follower = app.request('/swr-edge/data')
    await store.reads.reached(3)
    await turn()
    g.open()
    const [, followed] = await Promise.all([leader, follower])

    expect(followed.headers.get('x-cache')).toBe('HIT')
    expect(await followed.json()).toEqual({ n: 2 })
    expect(recording.hits).toMatchObject([{ coalesced: true, stale: false }])
  })

  // Another directive that requires revalidation: the same rule, and the window is not announced either.
  it('forbids it under proxyRevalidate too, and tells no cache downstream otherwise', async () => {
    let calls = 0

    @Controller('/swr-revalidate')
    class RevalidateController {
      @CacheControl({
        ttl: 60 * Second,
        staleWhileRevalidate: 30 * Second,
        staleIfError: 300 * Second,
        proxyRevalidate: true,
      })
      @Get('/proxy')
      proxy() {
        return { n: ++calls }
      }
    }
    void [RevalidateController]

    const spy = new RetentionSpy()
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(spy).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    const proxy = await app.request('/swr-revalidate/proxy')
    expect(proxy.headers.get('cache-control')).toBe('public, proxy-revalidate, max-age=60')
    age(70)

    // A client that would take a stale entry is not given one: the handler runs.
    const proxyAgain = await app.request('/swr-revalidate/proxy', { headers: { 'cache-control': 'max-stale' } })
    expect(proxyAgain.headers.get('x-cache')).toBe('MISS')
    expect(calls).toBe(2)
    expect(recording.hits).toEqual([])

    // Kept for the freshness lifetime alone.
    expect(spy.retentions).toEqual([60 * Second, 60 * Second])
  })

  // `noCache` is for the caches downstream. The store goes by the window, and the header does not announce one
  // (RFC 9111 §4.2.4): the follower is told what it got, `Age` included (RFC 9111 §5.1).
  it('serves followers the stale entry under noCache, and announces no window', async () => {
    let calls = 0
    const g = gate()

    @Controller('/swr-nocache')
    class NoCacheFollowersController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second, noCache: true })
      @Get('/data')
      async data() {
        calls++
        if (calls > 1) {
          await g.hold()
        }
        return { n: calls }
      }
    }
    void [NoCacheFollowersController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/swr-nocache/data')
    age(70)

    const leader = app.request('/swr-nocache/data')
    await g.seen
    // Answered while the leader is still held: it does not wait for the refresh.
    const followed = await app.request('/swr-nocache/data').finally(() => g.open())
    const led = await leader

    expect(followed.headers.get('x-cache')).toBe('STALE')
    expect(followed.headers.get('age')).toBe('70')
    expect(await followed.json()).toEqual({ n: 1 })
    expect(followed.headers.get('cache-control')).toBe('no-cache, public, max-age=60')
    expect(led.headers.get('x-cache')).toBe('MISS')
    expect(await led.json()).toEqual({ n: 2 })
  })

  it('keeps an entry for the longer of the two windows when a route declares both', async () => {
    let calls = 0
    let failing = false
    const g = gate()

    @Controller('/swr-sie')
    class BothController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second, staleIfError: 300 * Second })
      @Get('/data')
      async data() {
        calls++
        if (failing) {
          throw new Error('backend down')
        }
        if (calls === 2) {
          await g.hold()
        }
        return { n: calls }
      }
    }
    void [BothController]

    const spy = new RetentionSpy()
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(spy).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/swr-sie/data')
    age(70)

    // Within stale-while-revalidate: the follower is served the entry while the leader refreshes it.
    const leader = app.request('/swr-sie/data')
    await g.seen
    const follower = await app.request('/swr-sie/data')
    expect(follower.headers.get('x-cache')).toBe('STALE')
    expect(await follower.json()).toEqual({ n: 1 })
    g.open()
    expect((await leader).headers.get('x-cache')).toBe('MISS')

    // Past stale-while-revalidate, within stale-if-error: the refreshed entry stands in for the failure.
    age(100)
    failing = true
    const rescued = await app.request('/swr-sie/data')
    expect(rescued.status).toBe(200)
    expect(rescued.headers.get('x-cache')).toBe('STALE')
    expect(await rescued.json()).toEqual({ n: 2 })

    expect(recording.rescues).toHaveLength(1)
    expect(spy.retentions).toEqual([360 * Second, 360 * Second])
  })

  it('never serves stale to a request the entry does not satisfy, nor to only-if-cached', async () => {
    let calls = 0
    let holding = false
    const g = gate()

    @Controller('/swr-request')
    class RequestController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 300 * Second })
      @Get('/data')
      async data() {
        calls++
        if (holding) {
          await g.hold()
        }
        return { n: calls }
      }
    }
    void [RequestController]

    const store = new WatchedStore()
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(store).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/swr-request/data')
    age(50)
    const wantsFresher = await app.request('/swr-request/data', { headers: { 'cache-control': 'min-fresh=30' } })
    expect(wantsFresher.headers.get('x-cache')).toBe('MISS')
    expect(recording.misses.at(-1)?.reason).toBe('stale-for-request')

    // That miss stored a fresh entry; past its ttl again, and well within the stale window.
    age(70)
    holding = true
    const leader = app.request('/swr-request/data')
    await g.seen
    const impatient = await app.request('/swr-request/data', { headers: { 'cache-control': 'only-if-cached' } })
    // Too old for this request: it waits for the leader's fresh entry rather than take the stale one.
    const reads = store.reads.count
    const strict = app.request('/swr-request/data', { headers: { 'cache-control': 'max-age=10' } })
    await store.reads.reached(reads + 1)
    await turn()
    g.open()
    await leader
    const waited = await strict

    expect(impatient.status).toBe(504)
    expect(waited.headers.get('x-cache')).toBe('HIT')
    expect(recording.hits.filter(hit => hit.stale)).toEqual([])
    expect(recording.hits.at(-1)).toMatchObject({ coalesced: true })
  })
})

describe('max-stale, asked for by the client', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  // A client that accepts a stale entry is served what the route keeps, at once — no leader, no wait — and
  // only as stale as it said. A route that requires revalidation, or keeps nothing past its ttl, has nothing to
  // give it.
  it('serves the stale entry the route keeps at once, within what the client accepts, and never on a route that revalidates', async () => {
    const calls = { window: 0, strict: 0, plain: 0 }

    @Controller('/max-stale')
    class MaxStaleController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 300 * Second })
      @Get('/window')
      window() {
        return { n: ++calls.window }
      }

      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 300 * Second, mustRevalidate: true })
      @Get('/strict')
      strict() {
        return { n: ++calls.strict }
      }

      @CacheControl({ ttl: 60 * Second })
      @Get('/plain')
      plain() {
        return { n: ++calls.plain }
      }
    }
    void [MaxStaleController]

    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()
    const request = (path: string, cacheControl?: string) =>
      app.request(
        `/max-stale/${path}`,
        cacheControl === undefined ? {} : { headers: { 'cache-control': cacheControl } },
      )

    vi.useFakeTimers({ toFake: ['Date'] })
    await request('window')
    await request('strict')
    await request('plain')
    age(70)

    const any = await request('window', 'max-stale')
    expect(any.headers.get('x-cache')).toBe('STALE')
    expect(any.headers.get('age')).toBe('70')
    expect(await any.json()).toEqual({ n: 1 })
    expect(recording.hits.at(-1)).toMatchObject({ stale: true, coalesced: false, age: 70 * Second })

    const cached = await request('window', 'only-if-cached, max-stale=100')
    expect(cached.status).toBe(200)
    expect(cached.headers.get('x-cache')).toBe('STALE')

    // Stale by ten seconds, which is more than this client accepts: the handler runs.
    const tooStale = await request('window', 'max-stale=5')
    expect(tooStale.headers.get('x-cache')).toBe('MISS')
    expect(await tooStale.json()).toEqual({ n: 2 })
    expect(recording.misses.at(-1)?.reason).toBe('expired')

    const revalidates = await request('strict', 'max-stale')
    expect(revalidates.headers.get('x-cache')).toBe('MISS')
    expect(await revalidates.json()).toEqual({ n: 2 })

    const nothingKept = await request('plain', 'max-stale')
    expect(nothingKept.headers.get('x-cache')).toBe('MISS')
    expect(await nothingKept.json()).toEqual({ n: 2 })

    expect(calls).toEqual({ window: 2, strict: 2, plain: 2 })
  })

  // RFC 9111 §5.2.1.2: `max-stale=N` accepts an entry at most N seconds past its freshness. A route that sends
  // `no-cache` still keeps the entry for the client that asks for it.
  it('serves the entry a noCache route keeps, within what the client accepts', async () => {
    let calls = 0

    @Controller('/max-stale-nocache')
    class MaxStaleNoCacheController {
      @CacheControl({
        ttl: 60 * Second,
        staleWhileRevalidate: 30 * Second,
        staleIfError: 300 * Second,
        noCache: true,
      })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [MaxStaleNoCacheController]

    const spy = new RetentionSpy()
    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(spy)))
    close = () => app.close()
    await app.bootstrap()
    const request = (cacheControl: string) =>
      app.request('/max-stale-nocache/data', { headers: { 'cache-control': cacheControl } })

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/max-stale-nocache/data')
    age(70)

    const any = await request('max-stale')
    const edge = await request('max-stale=10')
    const tooStale = await request('max-stale=9')

    expect([any, edge, tooStale].map(res => res.headers.get('x-cache'))).toEqual(['STALE', 'STALE', 'MISS'])
    expect([any, edge].map(res => res.headers.get('age'))).toEqual(['70', '70'])
    expect(calls).toBe(2)
    expect(spy.retentions).toEqual([360 * Second, 360 * Second])
  })

  it("has nothing to give once the route's window is over", async () => {
    let calls = 0

    @Controller('/max-stale-edge')
    class MaxStaleEdgeController {
      @CacheControl({ ttl: 60 * Second, staleWhileRevalidate: 30 * Second })
      @Get('/data')
      data() {
        return { n: ++calls }
      }
    }
    void [MaxStaleEdgeController]

    const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/max-stale-edge/data')
    age(90)
    const res = await app.request('/max-stale-edge/data', { headers: { 'cache-control': 'max-stale' } })

    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(await res.json()).toEqual({ n: 2 })
  })
})

describe('stale-if-error, served by the store', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  let failing = false
  let failure = 500

  @Controller('/sie')
  class SIEController {
    @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second })
    @Header('Content-Language', 'en')
    @Get('/data')
    data() {
      if (failing) {
        throw new Error('backend down')
      }
      return { ok: true }
    }

    @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second })
    @Get('/gateway')
    @Args([$p.context()])
    gateway(ctx: IContext) {
      if (failing) {
        ctx.status(503)
        ctx.header('Retry-After', '30')
        ctx.header('Content-Type', 'text/plain')
        return 'down'
      }
      return { ok: true }
    }

    @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second })
    @Head('/existence')
    @Args([$p.context()])
    existence(ctx: IContext) {
      if (failing) {
        ctx.status(503)
        return 'down'
      }
      return undefined
    }

    @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second })
    @Head('/declared')
    @Args([$p.context()])
    declared(ctx: IContext) {
      if (failing) {
        ctx.status(503)
        return 'down'
      }
      ctx.header('Content-Length', '1234')
      return undefined
    }

    @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second, etag: false })
    @Get('/described')
    @Args([$p.context()])
    described(ctx: IContext) {
      if (failing) {
        ctx.status(503)
        ctx.header('Content-Language', 'de')
        ctx.header('Content-Location', '/errors/down')
        ctx.header('Content-Disposition', 'attachment; filename="error.txt"')
        ctx.header('ETag', '"error"')
        ctx.header('Content-Digest', 'sha-256=:ZXJyb3I=:')
        ctx.header('Repr-Digest', 'sha-256=:ZXJyb3I=:')
        ctx.header('Content-MD5', 'ZXJyb3I=')
        return 'down'
      }
      return { ok: true }
    }

    @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second })
    @Get('/missing')
    @Args([$p.context()])
    missing(ctx: IContext) {
      if (failing) {
        ctx.status(404)
        return { error: 'gone' }
      }
      return { ok: true }
    }

    @CacheControl({ ttl: 60 * Second })
    @Get('/plain')
    plain() {
      if (failing) {
        throw new Error('backend down')
      }
      return { ok: true }
    }

    @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second, noCache: true })
    @Get('/nocache')
    @Args([$p.context()])
    nocache(ctx: IContext) {
      if (failing) {
        ctx.status(failure)
        return { error: 'down' }
      }
      return { ok: true }
    }
  }
  void [SIEController]

  async function start(...routers: Router[]) {
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() })
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore()).observer(recording.observer)))
      .mount(...routers)
    close = () => app.close()
    await app.bootstrap()
    failing = false
    vi.useFakeTimers({ toFake: ['Date'] })

    return { app, recording }
  }

  it('replaces a 5xx the handler produced with the stale entry, stores nothing, and says so', async () => {
    const { app, recording } = await start()

    const stored = await app.request('/sie/data')
    age(100)
    failing = true

    const rescued = await app.request('/sie/data')

    expect(rescued.status).toBe(200)
    expect(rescued.headers.get('x-cache')).toBe('STALE')
    expect(rescued.headers.get('age')).toBe('100')
    expect(rescued.headers.get('content-language')).toBe('en')
    expect(rescued.headers.get('content-type')).toBe(stored.headers.get('content-type'))
    expect(rescued.headers.get('etag')).toBe(stored.headers.get('etag'))
    expect(rescued.headers.get('cache-control')).toBe('public, max-age=60, stale-if-error=300')
    expect(await rescued.json()).toEqual({ ok: true })

    expect(recording.stores).toHaveLength(1)
    expect(recording.misses.map(miss => miss.reason)).toEqual(['absent', 'expired'])
    expect(recording.rescues).toMatchObject([{ route: { url: '/sie/data' }, age: 100 * Second, replaced: 500 }])
    expect(recording.hits).toEqual([])
  })

  it('writes the stored headers over the error response, and drops its Retry-After', async () => {
    const { app } = await start()

    const stored = await app.request('/sie/gateway')
    age(100)
    failing = true

    const rescued = await app.request('/sie/gateway')

    expect(rescued.status).toBe(200)
    expect(rescued.headers.get('content-type')).toBe(stored.headers.get('content-type'))
    expect(rescued.headers.get('content-length')).toBe(stored.headers.get('content-length'))
    expect(rescued.headers.get('retry-after')).toBeNull()
    expect(await rescued.json()).toEqual({ ok: true })
  })

  it('carries over no header that describes the body of the error it replaced', async () => {
    const { app } = await start()

    await app.request('/sie/described')
    age(100)
    failing = true

    const rescued = await app.request('/sie/described')

    expect(rescued.status).toBe(200)
    expect(rescued.headers.get('x-cache')).toBe('STALE')
    expect({
      language: rescued.headers.get('content-language'),
      location: rescued.headers.get('content-location'),
      disposition: rescued.headers.get('content-disposition'),
      etag: rescued.headers.get('etag'),
      contentDigest: rescued.headers.get('content-digest'),
      reprDigest: rescued.headers.get('repr-digest'),
      contentMD5: rescued.headers.get('content-md5'),
    }).toEqual({
      language: null,
      location: null,
      disposition: null,
      etag: null,
      contentDigest: null,
      reprDigest: null,
      contentMD5: null,
    })
    expect(await rescued.json()).toEqual({ ok: true })
  })

  // A trace id names one request. A client that reports an outage with the id of the request that filled the entry sends
  // whoever looks it up to a request that went well.
  it('never answers with the trace id of the request that filled the entry', async () => {
    let requests = 0
    let traced = true
    const app = createWebApplication({ adapter: node() })
      .onSend(ctx => {
        requests++
        if (traced) {
          ctx.header('traceresponse', `trace-${requests}`)
        }
      })
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()
    failing = false
    vi.useFakeTimers({ toFake: ['Date'] })

    const filled = await app.request('/sie/data')
    traced = false
    const untraced = await app.request('/sie/data')
    traced = true
    age(100)
    failing = true
    const rescued = await app.request('/sie/data')

    expect([filled, untraced, rescued].map(res => res.headers.get('x-cache'))).toEqual(['MISS', 'HIT', 'STALE'])
    expect(filled.headers.get('traceresponse')).toBe('trace-1')
    expect(untraced.headers.get('traceresponse')).toBeNull()
    expect(rescued.headers.get('traceresponse')).toBe('trace-3')
  })

  it('leaves a 4xx, an error past the window, and an error on a route without the window alone', async () => {
    const { app } = await start()

    await app.request('/sie/missing')
    await app.request('/sie/data')
    await app.request('/sie/plain')
    failing = true

    age(100)
    expect((await app.request('/sie/missing')).status).toBe(404)
    expect((await app.request('/sie/plain')).status).toBe(500)

    age(300)
    const late = await app.request('/sie/data')
    expect(late.status).toBe(500)
    expect(late.headers.get('x-cache')).toBe('MISS')
  })

  it('answers the HEAD twin from the entry, with its length and no body', async () => {
    const { app } = await start()

    const stored = await app.request('/sie/data', { method: 'HEAD' })
    age(100)
    failing = true

    const head = await app.request('/sie/data', { method: 'HEAD' })

    expect(head.status).toBe(200)
    expect(head.headers.get('x-cache')).toBe('STALE')
    expect(head.headers.get('content-length')).toBe(stored.headers.get('content-length'))
    expect(await head.text()).toBe('')
  })

  it('claims no length for a stale HEAD with no body, neither zero nor that of the error', async () => {
    const { app } = await start()

    await app.request('/sie/existence', { method: 'HEAD' })
    age(100)
    failing = true

    const head = await app.request('/sie/existence', { method: 'HEAD' })

    expect(head.status).toBe(200)
    expect(head.headers.get('x-cache')).toBe('STALE')
    expect(head.headers.get('content-length')).toBeNull()
  })

  it('gives a stale HEAD with no body the length its handler declared, not that of the error', async () => {
    const { app } = await start()

    await app.request('/sie/declared', { method: 'HEAD' })
    age(100)
    failing = true

    const head = await app.request('/sie/declared', { method: 'HEAD' })

    expect(head.status).toBe(200)
    expect(head.headers.get('x-cache')).toBe('STALE')
    expect(head.headers.get('content-length')).toBe('1234')
  })

  it('answers a failing HEAD the 500 when only the GET has an entry', async () => {
    const { app } = await start()

    await app.request('/sie/data')
    age(100)
    failing = true

    const head = await app.request('/sie/data', { method: 'HEAD' })

    expect(head.status).toBe(500)
    expect(head.headers.get('x-cache')).toBe('MISS')
  })

  it('answers 304 to a client that already holds the entry', async () => {
    const { app } = await start()

    const stored = await app.request('/sie/data')
    await app.request('/sie/data', { method: 'HEAD' })
    age(100)
    failing = true

    const revalidated = await app.request('/sie/data', { headers: { 'if-none-match': stored.headers.get('etag')! } })

    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('x-cache')).toBe('STALE')
    expect(await revalidated.text()).toBe('')

    const head = await app.request('/sie/data', {
      method: 'HEAD',
      headers: { 'if-none-match': stored.headers.get('etag')! },
    })
    expect(head.status).toBe(304)
    expect(head.headers.get('x-cache')).toBe('STALE')
    expect(await head.text()).toBe('')
  })

  it('serves the followers of a rescued leader the same stale entry', async () => {
    let calls = 0
    const g = gate()

    @Controller('/sie-followers')
    class SIEFollowersController {
      @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second })
      @Get('/data')
      async data() {
        calls++
        if (calls > 1) {
          await g.hold()
          throw new Error('backend down')
        }
        return { n: calls }
      }
    }
    void [SIEFollowersController]

    const store = new WatchedStore()
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(store).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/sie-followers/data')
    age(100)

    const leader = app.request('/sie-followers/data')
    await g.seen
    const follower = app.request('/sie-followers/data')
    await store.reads.reached(3)
    await turn()
    g.open()
    const [led, followed] = await Promise.all([leader, follower])

    expect(led.headers.get('x-cache')).toBe('STALE')
    expect(followed.headers.get('x-cache')).toBe('STALE')
    expect(await followed.json()).toEqual({ n: 1 })
    expect(calls).toBe(2)
    expect(recording.hits).toMatchObject([{ stale: true, coalesced: true }])
    expect(recording.rescues).toHaveLength(1)
  })

  // The follower arrived within the window, so the entry still covers a failure of its own handler run.
  it('runs the handler for a follower when the window ended while it waited on a rescued leader', async () => {
    let calls = 0
    const g = gate()

    @Controller('/sie-follower-edge')
    class SIEFollowerEdgeController {
      @CacheControl({ ttl: 60 * Second, staleIfError: 300 * Second })
      @Get('/data')
      async data() {
        calls++
        if (calls > 1) {
          await g.hold()
          throw new Error('backend down')
        }
        return { n: calls }
      }
    }
    void [SIEFollowerEdgeController]

    const store = new WatchedStore()
    const recording = new Recording()
    const app = createWebApplication({ adapter: node() }).use(
      HTTPCaching(b => b.store(store).observer(recording.observer)),
    )
    close = () => app.close()
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['Date'] })
    await app.request('/sie-follower-edge/data')
    age(359)

    const leader = app.request('/sie-follower-edge/data')
    await g.seen
    const follower = app.request('/sie-follower-edge/data')
    await store.reads.reached(3)
    await turn()
    age(1)
    g.open()
    const [led, followed] = await Promise.all([leader, follower])

    expect(led.headers.get('x-cache')).toBe('STALE')
    expect(followed.headers.get('x-cache')).toBe('STALE')
    expect(calls).toBe(3)
    expect(recording.hits).toEqual([])
    expect(recording.misses.map(miss => miss.reason)).toEqual(['absent', 'expired', 'not-coalesced'])
    expect(recording.rescues).toHaveLength(2)
  })

  // RFC 9111 §4.2: a response is fresh while its freshness lifetime is greater than its age.
  it('is fresh until its ttl, and not at it', async () => {
    let calls = 0
    const router = new Router('/sie-fresh')
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second, staleIfError: 300 * Second } })
      .handler(() => ({ n: ++calls }))
    const { app, recording } = await start(router)

    await app.request('/sie-fresh/data')
    age(59)
    const fresh = await app.request('/sie-fresh/data')
    age(1)
    const expired = await app.request('/sie-fresh/data')

    expect(fresh.headers.get('x-cache')).toBe('HIT')
    expect(await fresh.json()).toEqual({ n: 1 })
    expect(expired.headers.get('x-cache')).toBe('MISS')
    expect(await expired.json()).toEqual({ n: 2 })
    expect(recording.misses.map(miss => miss.reason)).toEqual(['absent', 'expired'])
  })

  // RFC 5861 §4: an error is a 500, 502, 503 or 504, and the entry stands in for it up to the end of the window. The
  // `no-cache` the route sends is for the caches downstream, so the header does not announce the window (RFC 9111 §4.2.4).
  it.each([500, 502, 503, 504])(
    'replaces a %i with the stale entry under noCache, up to the end of the window',
    async status => {
      const { app, recording } = await start()

      await app.request('/sie/nocache')
      age(359)
      failing = true
      failure = status

      const rescued = await app.request('/sie/nocache')

      expect(rescued.status).toBe(200)
      expect(rescued.headers.get('x-cache')).toBe('STALE')
      expect(rescued.headers.get('age')).toBe('359')
      expect(rescued.headers.get('cache-control')).toBe('no-cache, public, max-age=60')
      expect(await rescued.json()).toEqual({ ok: true })
      expect(recording.rescues).toMatchObject([{ replaced: status }])

      // The window has ended: the error is the answer.
      age(1)
      const late = await app.request('/sie/nocache')

      expect(late.status).toBe(status)
      expect(late.headers.get('x-cache')).toBe('MISS')
      expect(recording.rescues).toHaveLength(1)
    },
  )

  // RFC 9111 §5.2.2.2, §5.2.2.8: a cache told to revalidate once stale answers the error, not the stale entry.
  it.each([
    { path: 'must-revalidate', options: { mustRevalidate: true } },
    { path: 'proxy-revalidate', options: { proxyRevalidate: true } },
    { path: 'must-revalidate-no-cache', options: { mustRevalidate: true, noCache: true } },
  ])('answers the error, never the stale entry, on a $path route', async ({ path, options }) => {
    const router = new Router('/sie-revalidate')
    router
      .get(`/${path}`)
      .config({ cache: { ttl: 60 * Second, staleIfError: 300 * Second, ...options } })
      .handler(ctx => {
        if (failing) {
          ctx.status(503)
          return { error: 'down' }
        }
        return { ok: true }
      })
    const { app, recording } = await start(router)

    await app.request(`/sie-revalidate/${path}`)
    age(100)
    failing = true

    const res = await app.request(`/sie-revalidate/${path}`)

    expect(res.status).toBe(503)
    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(recording.rescues).toEqual([])
  })
})
