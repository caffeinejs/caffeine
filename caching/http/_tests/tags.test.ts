import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC, token } from '@caffeinejs/di'
import {
  ErrConfiguration,
  ErrHTTPConflict,
  GuardResult,
  Router,
  createWebApplication,
  type Guard,
  type IContext,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MemoryHTTPCacheStore } from '../../store/memory/index.js'
import {
  HTTPCaching,
  type CacheErrorEvent,
  type CacheInvalidateEvent,
  type CacheInvalidateOptions,
  type CacheObserver,
  type CacheSkipEvent,
  type CacheStoreEvent,
  type CacheTagHeader,
  type CacheTags,
  type HTTPCacheStore,
  type HTTPCachingConfigurer,
  type HTTPCachingOptions,
} from '../index.js'
import { WatchedStore, gate, turn } from '../latch.testkit.js'

let close: (() => Promise<unknown>) | undefined

afterEach(async () => {
  vi.useRealTimers()
  await close?.()
  close = undefined
})

interface StartOptions {
  store?: HTTPCacheStore
  observer?: CacheObserver
  /** Runs on every request, before the cache reads the store. */
  before?: (ctx: IContext) => void
  /** Told of every error the application's error handler answers. */
  onFailure?: (error: Error) => void
  /** What a route that names `kGuard` is guarded by. */
  guard?: Guard
  tagHeader?: CacheTagHeader
  /** Installs the cache with these instead, `store`, `observer` and `tagHeader` left out. */
  caching?: HTTPCachingOptions | HTTPCachingConfigurer
}

const kGuard = token<Guard>(Symbol('guard of a tags test'))

// Programmatic routes on a container that reads no decorators, so no other test's controller is served here.
async function start(
  define: (router: Router) => void,
  { store, observer, before, onFailure, guard, tagHeader, caching }: StartOptions = {},
) {
  const router = new Router('/')
  define(router)

  const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
  close = () => app.close()
  if (guard !== undefined) {
    app.container.bind(kGuard, t => t.toValue(guard))
  }
  if (before !== undefined) {
    app.onRequest(before)
  }
  if (onFailure !== undefined) {
    app.onError((_ctx, error) => onFailure(error))
  }
  app.use(HTTPCaching(caching ?? { store: store ?? new WatchedStore(), observer, tagHeader })).mount(router)
  await app.bootstrap()

  return app
}

/** What the observer was told. */
function recorder() {
  const events = {
    skips: [] as CacheSkipEvent[],
    stores: [] as CacheStoreEvent[],
    invalidations: [] as CacheInvalidateEvent[],
    errors: [] as CacheErrorEvent[],
  }
  const observer: CacheObserver = {
    onSkip: event => void events.skips.push(event),
    onStore: event => void events.stores.push(event),
    onInvalidate: event => void events.invalidations.push(event),
    onError: event => void events.errors.push(event),
  }

  return { ...events, observer }
}

// Only the clock the cache reads an entry's age from is moved.
function age(seconds: number) {
  vi.setSystemTime(Date.now() + seconds * 1000)
}

async function seen(response: Response | Promise<Response>) {
  const res = await response

  return { cache: res.headers.get('x-cache'), body: await res.text() }
}

/**
 * A request reads its data, then a change commits and evicts the tag, then the request answers. What it answers is
 * older than the eviction, so it must not be what the next request is served.
 */
describe('an answer whose handler started before an eviction', () => {
  // `GET /pets` reads the data, and the first one is then held until `first.open()`. `PUT /pets` changes it and evicts.
  function pets(first: ReturnType<typeof gate>) {
    const state = { data: 'old', runs: 0 }
    const define = (router: Router) => {
      router
        .get('/pets')
        .config({ cache: { ttl: 60 * Second, tags: ['pets'] } })
        .handler(async () => {
          const read = state.data
          if (++state.runs === 1) {
            await first.hold()
          }
          return read
        })
      router
        .put('/pets')
        .config({ cacheInvalidate: { tags: ['pets'] } })
        .handler(() => {
          state.data = 'new'
          return 'changed'
        })
    }

    return { state, define }
  }

  it.each([
    ['a plain request', {}],
    ['a no-cache request, which refreshes the store', { 'cache-control': 'no-cache' }],
  ] as [string, Record<string, string>][])('is not served to a later request: %s', async (_name, headers) => {
    const first = gate()
    const app = await start(pets(first).define)

    const overlapped = app.request('/pets', { headers })
    await first.seen
    expect((await app.request('/pets', { method: 'PUT' })).status).toBe(200)
    first.open()

    expect((await seen(overlapped)).body).toBe('old')
    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'new' })
  })

  it('is not served to a request that waited on it, which runs the handler itself', async () => {
    const first = gate()
    const store = new WatchedStore()
    const misses: string[] = []
    const app = await start(pets(first).define, {
      store,
      observer: { onMiss: event => void misses.push(event.reason) },
    })

    const leader = app.request('/pets')
    await first.seen
    const follower = app.request('/pets')
    await store.reads.reached(2)
    await turn()
    await app.request('/pets', { method: 'PUT' })
    first.open()

    expect((await seen(leader)).body).toBe('old')
    expect(await seen(follower)).toEqual({ cache: 'MISS', body: 'new' })
    expect(misses).toEqual(['absent', 'not-coalesced'])
  })

  // The follower's data is as old as its first read of the store, not as the one it makes after waiting.
  it('is not stored by a request that loaded its data before it waited', async () => {
    const first = gate()
    const store = new WatchedStore()
    const loaded = new WeakMap<IContext, string>()
    const state = { data: 'old', runs: 0 }
    const app = await start(
      router => {
        router
          .get('/pets')
          .config({ cache: { ttl: 60 * Second, tags: ['pets'] } })
          .handler(async ctx => {
            if (++state.runs === 1) {
              await first.hold()
            }
            return loaded.get(ctx)!
          })
        router
          .put('/pets')
          .config({ cacheInvalidate: { tags: ['pets'] } })
          .handler(() => {
            state.data = 'new'
            return 'changed'
          })
      },
      { store, before: ctx => void loaded.set(ctx, state.data) },
    )

    const leader = app.request('/pets')
    await first.seen
    const follower = app.request('/pets')
    await store.reads.reached(2)
    await turn()
    await app.request('/pets', { method: 'PUT' })
    first.open()

    expect((await seen(leader)).body).toBe('old')
    expect((await seen(follower)).body).toBe('old')
    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'new' })
  })
})

const PRODUCT_TAGS = (req: IContext['req']) => [`product:${req.param('id')}`]

// `GET /products/:id` is a page cached under its own tag, and `PUT /products/:id` changes the product and evicts it.
// The page says how many times its product was changed, so a stale page can be told from a fresh one.
function products(status = 200) {
  const changes = new Map<string, number>()
  const define = (router: Router) => {
    router
      .get('/products/:id')
      .config({ cache: { ttl: 60 * Second, tags: PRODUCT_TAGS } })
      .handler(ctx => `${ctx.req.param('id')} v${changes.get(ctx.req.param('id')!) ?? 0}`)
    router
      .put('/products/:id')
      .config({ cacheInvalidate: { tags: PRODUCT_TAGS } })
      .handler(ctx => {
        const id = ctx.req.param('id')!
        changes.set(id, (changes.get(id) ?? 0) + 1)
        ctx.status(status)
        return 'changed'
      })
  }

  return { changes, define }
}

describe('tags that are a function of the request', () => {
  it('evicts the page of the product that changed and keeps the others', async () => {
    const recording = recorder()
    const app = await start(products().define, { observer: recording.observer })

    expect(await seen(app.request('/products/42'))).toEqual({ cache: 'MISS', body: '42 v0' })
    expect(await seen(app.request('/products/7'))).toEqual({ cache: 'MISS', body: '7 v0' })
    expect((await app.request('/products/42', { method: 'PUT' })).status).toBe(200)

    expect(await seen(app.request('/products/42'))).toEqual({ cache: 'MISS', body: '42 v1' })
    expect(await seen(app.request('/products/7'))).toEqual({ cache: 'HIT', body: '7 v0' })
    expect(recording.invalidations.map(event => event.tags)).toEqual([['product:42']])
  })

  it('hides both the GET and the HEAD entry of the page that changed', async () => {
    const app = await start(products().define)

    expect(await seen(app.request('/products/42'))).toEqual({ cache: 'MISS', body: '42 v0' })
    expect((await app.request('/products/42', { method: 'HEAD' })).headers.get('x-cache')).toBe('MISS')
    expect((await app.request('/products/42', { method: 'HEAD' })).headers.get('x-cache')).toBe('HIT')
    expect((await app.request('/products/42', { method: 'PUT' })).status).toBe(200)

    expect((await app.request('/products/42', { method: 'HEAD' })).headers.get('x-cache')).toBe('MISS')
    expect(await seen(app.request('/products/42'))).toEqual({ cache: 'MISS', body: '42 v1' })
  })

  it('lets the evicting route name its tags from the request body', async () => {
    const app = await start(router => {
      router
        .get('/categories/:name')
        .config({ cache: { ttl: 60 * Second, tags: req => [`category:${req.param('name')}`] } })
        .handler(ctx => `${ctx.req.param('name')}`)
      router
        .put('/categories')
        .config({ cacheInvalidate: { tags: req => [`category:${(req.body() as { category: string }).category}`] } })
        .handler(() => 'changed')
    })

    await app.request('/categories/books')
    await app.request('/categories/toys')
    const changed = await app.request('/categories', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category: 'books' }),
    })

    expect(changed.status).toBe(200)
    expect((await app.request('/categories/books')).headers.get('x-cache')).toBe('MISS')
    expect((await app.request('/categories/toys')).headers.get('x-cache')).toBe('HIT')
  })

  // A route that accepts several spellings of one value normalizes it in the function: the caching one runs on the
  // request as sent, the evicting one after validation.
  it('gives the caching function the text as sent, and the evicting one the converted value', async () => {
    const handedToCaching: unknown[] = []
    const handedToEvicting: unknown[] = []
    const recording = recorder()
    let page = 0
    const app = await start(
      router => {
        router
          .get('/products/:id')
          .schema({ params: $t.Object({ id: $t.Integer() }) })
          .config({
            cache: {
              ttl: 60 * Second,
              tags: req => {
                handedToCaching.push(req.param('id'))
                return [`product:${Number(req.param('id'))}`]
              },
            },
          })
          .handler(() => `page ${++page}`)
        router
          .put('/products/:id')
          .schema({ params: $t.Object({ id: $t.Integer() }) })
          .config({
            cacheInvalidate: {
              tags: req => {
                handedToEvicting.push(req.param('id'))
                return [`product:${Number(req.param('id'))}`]
              },
            },
          })
          .handler(() => 'changed')
      },
      { observer: recording.observer },
    )

    expect(await seen(app.request('/products/042'))).toEqual({ cache: 'MISS', body: 'page 1' })
    expect(await seen(app.request('/products/042'))).toEqual({ cache: 'HIT', body: 'page 1' })
    expect((await app.request('/products/42', { method: 'PUT' })).status).toBe(200)
    expect(await seen(app.request('/products/042'))).toEqual({ cache: 'MISS', body: 'page 2' })

    expect(handedToCaching).toStrictEqual(['042', '042', '042'])
    expect(handedToEvicting).toStrictEqual([42])
    expect(recording.invalidations.map(event => event.tags)).toEqual([['product:42']])
  })

  it('asks the route for its tags once for a request that waited on another one', async () => {
    const first = gate()
    const store = new WatchedStore()
    let asked = 0
    let runs = 0
    const app = await start(
      router => {
        router
          .get('/pets')
          .config({
            cache: {
              ttl: 60 * Second,
              tags: () => {
                asked++
                return ['pets']
              },
            },
          })
          .handler(async () => {
            if (++runs === 1) {
              await first.hold()
            }
            return 'pets'
          })
      },
      { store },
    )

    const leader = app.request('/pets')
    await first.seen
    const follower = app.request('/pets')
    await store.reads.reached(2)
    await turn()
    first.open()

    expect(await seen(leader)).toEqual({ cache: 'MISS', body: 'pets' })
    expect(await seen(follower)).toEqual({ cache: 'HIT', body: 'pets' })
    expect(asked).toBe(2)
  })

  it('keeps the tags the function returned even when the handler empties that array', async () => {
    const list = ['pets']
    const recording = recorder()
    const app = await start(
      router => {
        router
          .get('/pets')
          .config({ cache: { ttl: 60 * Second, tags: ['pets'] } })
          .handler(() => 'pets')
        router
          .put('/pets')
          .config({ cacheInvalidate: { tags: () => list } })
          .handler(() => {
            list.length = 0
            return 'changed'
          })
      },
      { observer: recording.observer },
    )

    await app.request('/pets')
    expect((await app.request('/pets', { method: 'PUT' })).status).toBe(200)

    expect(recording.invalidations.map(event => event.tags)).toEqual([['pets']])
    expect((await app.request('/pets')).headers.get('x-cache')).toBe('MISS')
  })

  // A client can send a brace, and a tag naming it must reach the store like any other.
  it('caches and evicts a page whose parameter holds a brace', async () => {
    const recording = recorder()
    const app = await start(products().define, { observer: recording.observer })

    expect(await seen(app.request('/products/%7Bx%7D'))).toEqual({ cache: 'MISS', body: '{x} v0' })
    expect(await seen(app.request('/products/%7Bx%7D'))).toEqual({ cache: 'HIT', body: '{x} v0' })
    expect((await app.request('/products/%7Bx%7D', { method: 'PUT' })).status).toBe(200)

    expect(await seen(app.request('/products/%7Bx%7D'))).toEqual({ cache: 'MISS', body: '{x} v1' })
    expect(recording.errors).toEqual([])
  })

  describe('a function that does not name its tags', () => {
    const thrown = new Error('no tags for you')
    const bad: [string, () => unknown][] = [
      [
        'throws',
        () => {
          throw thrown
        },
      ],
      ['returns a string', () => 'pets'],
      ['returns an empty tag', () => ['']],
      ['returns something that is not a tag', () => [undefined]],
      [
        'leaves a hole in its list',
        () => {
          const tags: string[] = []
          tags[1] = 'pets'
          return tags
        },
      ],
      [
        'rejects',
        async () => {
          throw new Error('no tags for you')
        },
      ],
    ]

    // A rejected promise nobody awaits is reported by the process, after the request is over.
    async function unhandled(run: () => Promise<void>) {
      const rejections: unknown[] = []
      const onRejection = (reason: unknown) => void rejections.push(reason)
      process.on('unhandledRejection', onRejection)
      try {
        await run()
        await turn()
        await turn()
      } finally {
        process.off('unhandledRejection', onRejection)
      }

      return rejections
    }

    it.each(bad)(
      "fails the request, and runs no handler, when the caching route's function %s",
      async (_name, tags) => {
        let runs = 0
        const app = await start(router => {
          router
            .get('/pets')
            .config({ cache: { ttl: 60 * Second, tags: tags as CacheTags } })
            .handler(() => {
              runs++
              return 'pets'
            })
        })

        const rejections = await unhandled(async () => {
          expect((await app.request('/pets')).status).toBe(500)
        })

        expect(runs).toBe(0)
        expect(rejections).toEqual([])
      },
    )

    it.each(bad)(
      "fails the request, before it changes anything, when the evicting route's function %s",
      async (_name, tags) => {
        let runs = 0
        const store = new MemoryHTTPCacheStore()
        const evict = vi.spyOn(store, 'evictByTag')
        const app = await start(
          router => {
            router
              .put('/pets')
              .config({ cacheInvalidate: { tags: tags as CacheTags } })
              .handler(() => {
                runs++
                return 'changed'
              })
          },
          { store },
        )

        const rejections = await unhandled(async () => {
          expect((await app.request('/pets', { method: 'PUT' })).status).toBe(500)
        })

        expect(runs).toBe(0)
        expect(evict).not.toHaveBeenCalled()
        expect(rejections).toEqual([])
      },
    )

    it.each([
      ['what it threw', bad[0][1], (error: Error) => expect(error).toBe(thrown)],
      ['ErrConfiguration', bad[1][1], (error: Error) => expect(error).toBeInstanceOf(ErrConfiguration)],
    ] as const)(
      'fails with %s through the application error handler, on both routes',
      async (_name, tags, isExpected) => {
        const failures: Error[] = []
        const app = await start(
          router => {
            router
              .get('/pets')
              .config({ cache: { ttl: 60 * Second, tags: tags as CacheTags } })
              .handler(() => 'pets')
            router
              .put('/pets')
              .config({ cacheInvalidate: { tags: tags as CacheTags } })
              .handler(() => 'changed')
          },
          { onFailure: error => void failures.push(error) },
        )

        expect((await app.request('/pets')).status).toBe(500)
        expect((await app.request('/pets', { method: 'PUT' })).status).toBe(500)

        expect(failures).toHaveLength(2)
        failures.forEach(isExpected)
      },
    )
  })

  describe('a function that names no tag', () => {
    it('stores the response under no tag, and evicts nothing', async () => {
      const store = new MemoryHTTPCacheStore()
      const evict = vi.spyOn(store, 'evictByTag')
      const recording = recorder()
      const app = await start(
        router => {
          router
            .get('/pets')
            .config({ cache: { ttl: 60 * Second, tags: () => [] } })
            .handler(() => 'pets')
          router
            .get('/owners')
            .config({ cache: { ttl: 60 * Second, tags: ['owners'] } })
            .handler(() => 'owners')
          router
            .put('/pets')
            .config({ cacheInvalidate: { tags: () => [] } })
            .handler(() => 'changed')
        },
        { store, observer: recording.observer },
      )

      expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'pets' })
      expect(await seen(app.request('/pets'))).toEqual({ cache: 'HIT', body: 'pets' })
      expect(recording.stores.map(event => event.tags)).toEqual([[]])

      await app.request('/owners')
      expect((await app.request('/pets', { method: 'PUT' })).status).toBe(200)

      expect(evict).not.toHaveBeenCalled()
      expect(recording.invalidations).toEqual([])
      expect((await app.request('/pets')).headers.get('x-cache')).toBe('HIT')
      expect((await app.request('/owners')).headers.get('x-cache')).toBe('HIT')
    })
  })

  // RFC 9111 4.4: a non-error response to an unsafe method invalidates.
  describe('a change answered with', () => {
    it.each([
      [303, true],
      [400, false],
      [500, false],
    ] as [number, boolean][])('%i evicts the page: %s', async (status, evicts) => {
      const app = await start(products(status).define)

      await app.request('/products/42')
      expect((await app.request('/products/42', { method: 'PUT', redirect: 'manual' })).status).toBe(status)

      expect(await seen(app.request('/products/42'))).toEqual(
        evicts ? { cache: 'MISS', body: '42 v1' } : { cache: 'HIT', body: '42 v0' },
      )
    })
  })
})

// A handler can save its change and then fail on what follows: a message it cannot publish, a service that hangs.
describe('a change answered with an error', () => {
  // `GET /pets` answers the data, and `PUT /pets` changes it and then does what `after` does.
  function pets(invalidate: CacheInvalidateOptions, after: () => unknown, timeout?: Duration) {
    const state = { data: 'old' }

    return (router: Router) => {
      router
        .get('/pets')
        .config({ cache: { ttl: 60 * Second, tags: ['pets'] } })
        .handler(() => state.data)

      const put = router.put('/pets').config({ cacheInvalidate: invalidate })
      if (timeout !== undefined) {
        put.timeout(timeout)
      }
      put.handler(() => {
        state.data = 'new'
        return after()
      })
    }
  }

  const lists: [string, CacheTags][] = [
    ['a list', ['pets']],
    ['a function', () => ['pets']],
  ]
  const failures: [number, Error][] = [
    [409, new ErrHTTPConflict()],
    [500, new Error('the broker is down')],
  ]

  it.each(lists.flatMap(([kind, tags]) => failures.map(([status, error]) => ({ kind, tags, status, error }))))(
    'evicts with evictOnError when the handler saved and then threw: tags as $kind, a $status',
    async ({ tags, status, error }) => {
      const recording = recorder()
      const failing = pets({ tags, evictOnError: true }, () => {
        throw error
      })
      const app = await start(failing, { observer: recording.observer })

      expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'old' })
      expect((await app.request('/pets', { method: 'PUT' })).status).toBe(status)

      expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'new' })
      expect(recording.invalidations.map(event => event.tags)).toEqual([['pets']])
    },
  )

  // Evicted before the handler is over, the old data could be read and stored again. Answered before the eviction is
  // over, the client could still read it.
  it('evicts with evictOnError once the handler failed, and answers once the eviction is over', async () => {
    const saved = gate()
    const evicting = gate()
    const store = new WatchedStore()
    const evict = vi.spyOn(store, 'evictByTag').mockImplementation(async tags => {
      await evicting.hold()
      await store.inner.evictByTag(tags)
    })
    const failing = pets({ tags: ['pets'], evictOnError: true }, async () => {
      await saved.hold()
      throw new Error('the broker is down')
    })
    const app = await start(failing, { store })
    await app.request('/pets')

    let answered = false
    const changed = app.request('/pets', { method: 'PUT' }).finally(() => (answered = true))
    await saved.seen
    expect(evict).not.toHaveBeenCalled()
    expect(await seen(app.request('/pets'))).toEqual({ cache: 'HIT', body: 'old' })

    saved.open()
    await evicting.seen
    await turn()
    expect(answered).toBe(false)

    evicting.open()
    expect((await changed).status).toBe(500)
    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'new' })
  })

  it('evicts with evictOnError when the route timed out after the save', async () => {
    const held = gate()
    const app = await start(pets({ tags: ['pets'], evictOnError: true }, () => held.hold(), 20 * Millisecond))

    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'old' })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const changed = app.request('/pets', { method: 'PUT' })
    await held.seen
    await vi.advanceTimersByTimeAsync(20)
    expect((await changed).status).toBe(503)
    vi.useRealTimers()

    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'new' })
    held.open()
  })

  it('still evicts with evictOnError when the change is answered with a success', async () => {
    const app = await start(pets({ tags: ['pets'], evictOnError: true }, () => 'changed'))

    await app.request('/pets')
    expect((await app.request('/pets', { method: 'PUT' })).status).toBe(200)

    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'new' })
  })

  // Otherwise a client with no right to change anything could keep the cache empty.
  it.each([
    ['a guard', '/pets/1', { 'x-anonymous': 'yes' }, 401],
    ['validation', '/pets/abc', {}, 400],
  ] as [string, string, Record<string, string>, number][])(
    'evicts nothing with evictOnError for a request refused by %s',
    async (_by, url, headers, status) => {
      const recording = recorder()
      let handled = 0
      const app = await start(
        router => {
          router
            .get('/pets')
            .config({ cache: { ttl: 60 * Second, tags: ['pets'] } })
            .handler(() => 'pets')
          router
            .put('/pets/:id')
            .guards([kGuard])
            .schema({ params: $t.Object({ id: $t.Integer() }) })
            .config({ cacheInvalidate: { tags: ['pets'], evictOnError: true } })
            .handler(() => {
              handled++
              return 'changed'
            })
        },
        {
          observer: recording.observer,
          guard: {
            guard: ({ context }) =>
              context.req.header('x-anonymous') === undefined || GuardResult.unauthenticated('sign in first'),
          },
        },
      )

      await app.request('/pets')
      expect((await app.request(url, { method: 'PUT', headers })).status).toBe(status)

      expect(handled).toBe(0)
      expect(recording.invalidations).toEqual([])
      expect((await app.request('/pets')).headers.get('x-cache')).toBe('HIT')
    },
  )
})

describe('a tagged route whose versions are read before the handler', () => {
  function pets(store: HTTPCacheStore, recording = recorder()) {
    let runs = 0
    const state = { fail: false }
    const define = (router: Router) => {
      router
        .get('/pets')
        .config({ cache: { ttl: 60 * Second, staleIfError: 300 * Second, tags: ['pets'] } })
        .handler(ctx => {
          runs++
          if (state.fail) {
            ctx.status(503)
            return 'down'
          }
          return `pets v${runs}`
        })
    }

    return { define, state, start: () => start(define, { store, observer: recording.observer }) }
  }

  // The request that asks for a fresh response refreshes the store, so the versions its answer is stored under are read
  // before the handler runs.
  it.each([
    ['no-cache', { 'cache-control': 'no-cache' }],
    ['max-age=0', { 'cache-control': 'max-age=0' }],
    ['Pragma: no-cache', { pragma: 'no-cache' }],
  ] as [string, Record<string, string>][])('is refreshed by a request that says %s', async (_name, headers) => {
    const app = await pets(new MemoryHTTPCacheStore()).start()

    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'pets v1' })
    expect(await seen(app.request('/pets', { headers }))).toEqual({ cache: 'BYPASS', body: 'pets v2' })

    expect(await seen(app.request('/pets'))).toEqual({ cache: 'HIT', body: 'pets v2' })
  })

  it('refreshes the entry of a HEAD that says no-cache', async () => {
    const app = await pets(new MemoryHTTPCacheStore()).start()

    const first = await app.request('/pets', { method: 'HEAD' })
    const refresh = await app.request('/pets', { method: 'HEAD', headers: { 'cache-control': 'no-cache' } })
    const next = await app.request('/pets', { method: 'HEAD' })

    expect(first.headers.get('x-cache')).toBe('MISS')
    expect(refresh.headers.get('x-cache')).toBe('BYPASS')
    expect(refresh.headers.get('etag')).not.toBe(first.headers.get('etag'))
    expect(next.headers.get('x-cache')).toBe('HIT')
    expect(next.headers.get('etag')).toBe(refresh.headers.get('etag'))
  })

  it('is not stored when the store could not answer the versions, and a response with no tag is', async () => {
    const store = new MemoryHTTPCacheStore()
    vi.spyOn(store, 'get').mockRejectedValue(new Error('the store is down'))
    const put = vi.spyOn(store, 'put')
    const recording = recorder()
    const app = await start(
      router => {
        router
          .get('/tagged')
          .config({ cache: { ttl: 60 * Second, tags: ['pets'] } })
          .handler(() => 'tagged')
        router
          .get('/plain')
          .config({ cache: { ttl: 60 * Second } })
          .handler(() => 'plain')
        router
          .get('/none')
          .config({ cache: { ttl: 60 * Second, tags: () => [] } })
          .handler(() => 'none')
      },
      { store, observer: recording.observer },
    )

    expect((await app.request('/tagged')).status).toBe(200)
    expect((await app.request('/plain')).status).toBe(200)
    expect((await app.request('/none')).status).toBe(200)

    expect(recording.errors.map(event => event.operation)).toEqual(['get', 'get', 'get'])
    expect(recording.skips.map(event => [event.route.url, event.reason])).toEqual([['/tagged', 'unknown-tag-versions']])
    expect(recording.stores.map(event => event.route.url)).toEqual(['/plain', '/none'])
    expect(put).toHaveBeenCalledTimes(2)
  })

  // A store may leave out an entry whose tag changed, and says nothing of it.
  it('is reported as handed to the store, and is a miss again, when the store left it out', async () => {
    const store = new MemoryHTTPCacheStore()
    vi.spyOn(store, 'put').mockResolvedValue()
    const recording = recorder()
    const app = await pets(store, recording).start()

    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'pets v1' })
    expect(recording.stores.map(event => event.tags)).toEqual([['pets']])
    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'pets v2' })
  })

  // RFC 9110 13.2.1, 14.2: the handler answers these, and learning the versions would read the stored body on every
  // part request.
  it.each(
    [
      ['Range', { range: 'bytes=0-1' }],
      ['If-Match', { 'if-match': '*' }],
      ['If-Unmodified-Since', { 'if-unmodified-since': 'Wed, 21 Oct 2099 07:28:00 GMT' }],
    ].flatMap(([name, header]) => [
      [name, header],
      [`${name} with no-cache`, { ...(header as object), 'cache-control': 'no-cache' }],
    ]) as [string, Record<string, string>][],
  )(
    'does not store the whole response a request with %s may get, and does not read the store',
    async (_name, headers) => {
      const store = new MemoryHTTPCacheStore()
      const get = vi.spyOn(store, 'get')
      const put = vi.spyOn(store, 'put')
      const recording = recorder()
      const app = await pets(store, recording).start()

      const res = await app.request('/pets', { headers })

      expect(res.status).toBe(200)
      expect(get).not.toHaveBeenCalled()
      expect(put).not.toHaveBeenCalled()
      expect(recording.skips.map(event => event.reason)).toEqual(['unknown-tag-versions'])
    },
  )

  // RFC 9111 5.2.1.4: no-cache asks for a validated response, so a stored one never stands in for it, not even for a 5xx.
  it('answers a no-cache request the error the handler produced, though a stale entry could replace it for others', async () => {
    const route = pets(new MemoryHTTPCacheStore())
    const app = await route.start()

    expect(await seen(app.request('/pets'))).toEqual({ cache: 'MISS', body: 'pets v1' })
    age(100)
    route.state.fail = true

    const plain = await app.request('/pets')
    expect(plain.status).toBe(200)
    expect(await seen(plain)).toEqual({ cache: 'STALE', body: 'pets v1' })

    const refresh = await app.request('/pets', { headers: { 'cache-control': 'no-cache' } })
    expect(refresh.status).toBe(503)
    expect(await seen(refresh)).toEqual({ cache: 'BYPASS', body: 'down' })
  })

  // RFC 9111 5.2.1.5: nothing of the request is kept, so the store is not asked for anything.
  it('touches the store not at all for a request that says no-cache, no-store', async () => {
    const store = new MemoryHTTPCacheStore()
    const get = vi.spyOn(store, 'get')
    const put = vi.spyOn(store, 'put')
    const app = await pets(store).start()

    const res = await app.request('/pets', { headers: { 'cache-control': 'no-cache, no-store' } })

    expect(await seen(res)).toEqual({ cache: 'BYPASS', body: 'pets v1' })
    expect(get).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })
})

describe('the tag header', () => {
  const fastly: CacheTagHeader = { name: 'Surrogate-Key', format: tags => tags.join(' ') }
  const tagOf = (res: Response) => res.headers.get('surrogate-key')

  // A route with two tags, stored for a minute, whose handler can be told to fail or to answer with its own headers.
  function catalog(policy: Record<string, unknown> = {}) {
    let runs = 0
    const state = { status: 200, headers: {} as Record<string, string> }
    const define = (router: Router) => {
      router
        .get('/catalog')
        .config({ cache: { ttl: 60 * Second, tags: ['catalog', 'pets'], ...policy } })
        .handler(ctx => {
          runs++
          ctx.status(state.status)
          for (const [name, value] of Object.entries(state.headers)) {
            ctx.header(name, value)
          }
          return `catalog v${runs}`
        })
    }

    return { define, state }
  }

  it("names the route's tags on a miss, a hit and a 304 the store answers", async () => {
    const app = await start(catalog().define, { tagHeader: fastly })

    const miss = await app.request('/catalog')
    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(tagOf(miss)).toBe('catalog pets')

    const hit = await app.request('/catalog')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(tagOf(hit)).toBe('catalog pets')

    const revalidated = await app.request('/catalog', { headers: { 'if-none-match': hit.headers.get('etag')! } })
    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('x-cache')).toBe('HIT')
    expect(tagOf(revalidated)).toBe('catalog pets')
  })

  it('names the tags a function reads off the request', async () => {
    const app = await start(
      router => {
        router
          .get('/p/:id')
          .config({ cache: { ttl: 60 * Second, tags: req => [`product:${req.param('id')}`] } })
          .handler(ctx => `${ctx.req.param('id')}`)
      },
      { tagHeader: fastly },
    )

    expect(tagOf(await app.request('/p/1'))).toBe('product:1')
    expect(tagOf(await app.request('/p/2'))).toBe('product:2')
  })

  it("carries them on the 304 the handler's response becomes", async () => {
    const route = catalog()
    route.state.headers = { etag: '"v1"' }
    const app = await start(route.define, { tagHeader: fastly })

    const res = await app.request('/catalog', { headers: { 'if-none-match': '"v1"' } })

    expect(res.status).toBe(304)
    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(tagOf(res)).toBe('catalog pets')
  })

  it('carries them on a stale entry that stands in for a 5xx, and on its 304', async () => {
    const route = catalog({ staleIfError: 300 * Second })
    const app = await start(route.define, { store: new MemoryHTTPCacheStore(), tagHeader: fastly })

    const stored = await app.request('/catalog')
    age(100)
    route.state.status = 503

    const stale = await app.request('/catalog')
    expect(stale.status).toBe(200)
    expect(stale.headers.get('x-cache')).toBe('STALE')
    expect(tagOf(stale)).toBe('catalog pets')

    const revalidated = await app.request('/catalog', { headers: { 'if-none-match': stored.headers.get('etag')! } })
    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('x-cache')).toBe('STALE')
    expect(tagOf(revalidated)).toBe('catalog pets')
  })

  it('sends none when unset', async () => {
    const app = await start(catalog().define)

    const res = await app.request('/catalog')

    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(tagOf(res)).toBe(null)
  })

  it.each([
    ['private', { privacy: 'private' }, {}],
    ['no-store', { noStore: true }, {}],
    ['storeIdentified without privacy', { storeIdentified: true }, {}],
    ['an identified client without privacy', {}, { authorization: 'Bearer x' }],
  ] as [string, Record<string, unknown>, Record<string, string>][])(
    'sends none on a response that is %s',
    async (_name, policy, headers) => {
      const format = vi.fn((tags: readonly string[]) => tags.join(' '))
      const app = await start(catalog(policy).define, { tagHeader: { name: 'Surrogate-Key', format } })

      const res = await app.request('/catalog', { headers })

      expect(res.status).toBe(200)
      expect(tagOf(res)).toBe(null)
      expect(format).toHaveBeenCalledTimes(0)
    },
  )

  // The route answers every client as public, and stores no identified client's response: a CDN still keeps it.
  it('names them on a public response to an identified client that is not stored', async () => {
    const tags = vi.fn(() => ['catalog'])
    const app = await start(
      router => {
        router
          .get('/catalog')
          .config({ cache: { ttl: 60 * Second, privacy: 'public', storeIdentified: false, tags } })
          .handler(() => 'catalog')
      },
      { tagHeader: fastly },
    )

    const res = await app.request('/catalog', { headers: { authorization: 'Bearer x' } })

    expect(res.headers.get('x-cache')).toBe('BYPASS')
    expect(tagOf(res)).toBe('catalog')
    expect(tags).toHaveBeenCalledTimes(1)
  })

  it.each(['private', 'max-age=0, No-Store'])(
    'sends none when the handler wrote Cache-Control: %s',
    async cacheControl => {
      const route = catalog()
      route.state.headers = { 'cache-control': cacheControl }
      const format = vi.fn((tags: readonly string[]) => tags.join(' '))
      const app = await start(route.define, { tagHeader: { name: 'Surrogate-Key', format } })

      const res = await app.request('/catalog')

      expect(res.headers.get('cache-control')).toBe(cacheControl)
      expect(tagOf(res)).toBe(null)
      expect(format).toHaveBeenCalledTimes(0)
    },
  )

  // The entry is stored under the tags of the request that stored it, and its eviction goes by them.
  it('carries on a hit the tags of the request that stored the entry', async () => {
    const app = await start(
      router => {
        router
          .get('/shelf')
          .config({ cache: { ttl: 60 * Second, tags: req => [`shelf:${req.header('x-shelf') ?? 'none'}`] } })
          .handler(() => 'shelf')
      },
      { tagHeader: fastly },
    )

    expect(tagOf(await app.request('/shelf', { headers: { 'x-shelf': 'a' } }))).toBe('shelf:a')

    const hit = await app.request('/shelf', { headers: { 'x-shelf': 'b' } })
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(tagOf(hit)).toBe('shelf:a')
  })

  it('names them on a status the route does not store', async () => {
    const route = catalog()
    route.state.status = 404
    const app = await start(route.define, { tagHeader: fastly })

    const res = await app.request('/catalog')

    expect(res.status).toBe(404)
    expect(tagOf(res)).toBe('catalog pets')
  })

  // The header changes nothing of what is stored: a request the store takes no part in still stores nothing.
  it.each([
    ['If-Match', { 'if-match': '*' }],
    ['If-Unmodified-Since', { 'if-unmodified-since': 'Wed, 21 Oct 2099 07:28:00 GMT' }],
  ] as [string, Record<string, string>][])(
    'stores nothing for a request with %s when the route names no tag',
    async (_name, headers) => {
      const store = new MemoryHTTPCacheStore()
      const put = vi.spyOn(store, 'put')
      const recording = recorder()
      const app = await start(
        router => {
          router
            .get('/none')
            .config({ cache: { ttl: 60 * Second, tags: () => [] } })
            .handler(() => 'none')
        },
        { store, observer: recording.observer, tagHeader: fastly },
      )

      const res = await app.request('/none', { headers })

      expect(res.status).toBe(200)
      expect(put).not.toHaveBeenCalled()
      expect(recording.skips.map(event => event.reason)).toEqual(['unknown-tag-versions'])
    },
  )

  it('formats nothing when the request names no tag', async () => {
    const format = vi.fn((tags: readonly string[]) => tags.join(' '))
    const app = await start(
      router => {
        router
          .get('/none')
          .config({ cache: { ttl: 60 * Second, tags: () => [] } })
          .handler(() => 'none')
      },
      { tagHeader: { name: 'Surrogate-Key', format } },
    )

    const res = await app.request('/none')

    expect(res.status).toBe(200)
    expect(tagOf(res)).toBe(null)
    expect(format).toHaveBeenCalledTimes(0)
  })

  it('names them on a response that is not stored', async () => {
    const app = await start(catalog().define, { tagHeader: fastly })

    const res = await app.request('/catalog', { headers: { 'cache-control': 'no-store' } })

    expect(res.headers.get('x-cache')).toBe('BYPASS')
    expect(tagOf(res)).toBe('catalog pets')
  })

  // A request with a precondition is the handler's alone, so the store takes no part in it; its tags are read as sent.
  it('reads the tags before validation on a request the store takes no part in', async () => {
    const handed: unknown[] = []
    const app = await start(
      router => {
        router
          .get('/products/:id')
          .schema({ params: $t.Object({ id: $t.Integer() }) })
          .config({
            cache: {
              ttl: 60 * Second,
              tags: req => {
                handed.push(req.param('id'))
                return [`product:${req.param('id')}`]
              },
            },
          })
          .handler(() => 'page')
      },
      { tagHeader: fastly },
    )

    const res = await app.request('/products/042', { headers: { 'if-match': '"x"' } })

    expect(res.headers.get('x-cache')).toBe('BYPASS')
    expect(tagOf(res)).toBe('product:042')
    expect(handed).toStrictEqual(['042'])
  })

  it('leaves out a value the server would refuse, and stores the response without it', async () => {
    const recording = recorder()
    const app = await start(
      router => {
        router
          .get('/search')
          .config({ cache: { ttl: 60 * Second, tags: req => [`q:${req.query('q')}`] } })
          .handler(() => 'results')
      },
      { tagHeader: fastly, observer: recording.observer },
    )

    const first = await app.request('/search?q=%C4%80')
    expect(first.status).toBe(200)
    expect(await first.text()).toBe('results')
    expect(tagOf(first)).toBe(null)
    expect(recording.errors).toHaveLength(1)
    expect(recording.errors[0]!.operation).toBe('tag-header')
    expect(recording.errors[0]!.error).toBeInstanceOf(ErrConfiguration)

    const second = await app.request('/search?q=%C4%80')
    expect(second.status).toBe(200)
    expect(second.headers.get('x-cache')).toBe('HIT')
    expect(tagOf(second)).toBe(null)
  })

  it('leaves the header out when format throws', async () => {
    const boom = new Error('boom')
    const recording = recorder()
    const app = await start(catalog().define, {
      tagHeader: {
        name: 'Surrogate-Key',
        format: () => {
          throw boom
        },
      },
      observer: recording.observer,
    })

    const res = await app.request('/catalog')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('catalog v1')
    expect(tagOf(res)).toBe(null)
    expect(recording.errors).toHaveLength(1)
    expect(recording.errors[0]!.operation).toBe('tag-header')
    expect(recording.errors[0]!.error).toBe(boom)
  })

  it.each([
    ['the builder', (b => b.store(new WatchedStore()).tagHeader(fastly)) as HTTPCachingConfigurer],
    ['config()', (b => b.config({ store: new WatchedStore(), tagHeader: fastly })) as HTTPCachingConfigurer],
    [
      'the builder over config()',
      (b =>
        b
          .config({ store: new WatchedStore(), tagHeader: { name: 'Surrogate-Key', format: () => 'from-config' } })
          .tagHeader(fastly)) as HTTPCachingConfigurer,
    ],
  ])('is set through %s', async (_name, caching) => {
    const app = await start(catalog().define, { caching })

    expect(tagOf(await app.request('/catalog'))).toBe('catalog pets')
  })

  it('names them whatever Cache-Control the handler wrote', async () => {
    const route = catalog()
    route.state.headers = { 'cache-control': 'public, max-age=1' }
    const app = await start(route.define, { tagHeader: fastly })

    const res = await app.request('/catalog')

    expect(res.headers.get('cache-control')).toBe('public, max-age=1')
    expect(tagOf(res)).toBe('catalog pets')
  })

  it('names them over a tag header the handler wrote', async () => {
    const route = catalog()
    route.state.headers = { 'surrogate-key': 'mine' }
    const app = await start(route.define, { tagHeader: fastly })

    expect(tagOf(await app.request('/catalog'))).toBe('catalog pets')
  })

  it('names them on the 500 a thrown error becomes', async () => {
    const app = await start(
      router => {
        router
          .get('/catalog')
          .config({ cache: { ttl: 60 * Second, tags: ['catalog'] } })
          .handler(() => {
            throw new Error('down')
          })
      },
      { tagHeader: fastly },
    )

    const res = await app.request('/catalog')

    expect(res.status).toBe(500)
    expect(tagOf(res)).toBe('catalog')
  })

  it('names them on a HEAD, a miss and a hit', async () => {
    const app = await start(catalog().define, { tagHeader: fastly })

    const miss = await app.request('/catalog', { method: 'HEAD' })
    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(tagOf(miss)).toBe('catalog pets')

    const hit = await app.request('/catalog', { method: 'HEAD' })
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(tagOf(hit)).toBe('catalog pets')
  })

  // Fastly splits its key header on spaces; Cloudflare, Akamai, Google Cloud CDN and CloudFront split theirs on commas.
  it.each([
    ['Surrogate-Key', 'catalog pets'],
    ['surrogate-KEY', 'catalog pets'],
    ['Cache-Tag', 'catalog,pets'],
    ['Edge-Cache-Tag', 'catalog,pets'],
  ])('joins the tags for %s when no format is given', async (name, value) => {
    const app = await start(catalog().define, { tagHeader: { name } })

    const miss = await app.request('/catalog')
    expect(miss.headers.get(name)).toBe(value)

    const hit = await app.request('/catalog')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get(name)).toBe(value)
  })

  it('leaves out a joined value the server would refuse when no format is given', async () => {
    const recording = recorder()
    const app = await start(
      router => {
        router
          .get('/search')
          .config({ cache: { ttl: 60 * Second, tags: req => [`q:${req.query('q')}`] } })
          .handler(() => 'results')
      },
      { tagHeader: { name: 'Cache-Tag' }, observer: recording.observer },
    )

    const first = await app.request('/search?q=%C4%80')
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-tag')).toBe(null)
    expect(recording.errors).toHaveLength(1)
    expect(recording.errors[0]!.operation).toBe('tag-header')
    expect(recording.errors[0]!.error).toBeInstanceOf(ErrConfiguration)

    const second = await app.request('/search?q=%C4%80')
    expect(second.status).toBe(200)
    expect(second.headers.get('x-cache')).toBe('HIT')
    expect(second.headers.get('cache-tag')).toBe(null)
  })

  it('writes the name and the value it is given, on a miss, a hit and a 304', async () => {
    const app = await start(catalog().define, { tagHeader: { name: 'Cache-Tag', format: tags => tags.join('|') } })

    const miss = await app.request('/catalog')
    expect(miss.headers.get('cache-tag')).toBe('catalog|pets')
    expect(tagOf(miss)).toBe(null)

    const hit = await app.request('/catalog')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('cache-tag')).toBe('catalog|pets')

    const revalidated = await app.request('/catalog', { headers: { 'if-none-match': hit.headers.get('etag')! } })
    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('cache-tag')).toBe('catalog|pets')
  })

  it('leaves out the tag header the handler wrote when format throws, on the miss and the hit', async () => {
    const boom = new Error('boom')
    const recording = recorder()
    const route = catalog()
    route.state.headers = { 'surrogate-key': 'legacy' }
    const app = await start(route.define, {
      tagHeader: {
        name: 'Surrogate-Key',
        format: () => {
          throw boom
        },
      },
      observer: recording.observer,
    })

    const miss = await app.request('/catalog')
    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(tagOf(miss)).toBe(null)

    const hit = await app.request('/catalog')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(await hit.text()).toBe('catalog v1')
    expect(tagOf(hit)).toBe(null)
    expect(recording.errors).toHaveLength(1)
    expect(recording.errors[0]!.error).toBe(boom)
  })

  it('leaves out the tag header the handler wrote on a response it makes private', async () => {
    const route = catalog()
    route.state.headers = { 'cache-control': 'private', 'surrogate-key': 'legacy' }
    const app = await start(route.define, { tagHeader: fastly })

    expect(tagOf(await app.request('/catalog'))).toBe(null)
  })

  // The cache answers an identified client as private on a route that does not say: its tags are not even read, so a
  // handler's own public answer to it carries none.
  it('reads no tags for an identified client on a route without privacy', async () => {
    const tags = vi.fn(() => ['catalog'])
    const app = await start(
      router => {
        router
          .get('/catalog')
          .config({ cache: { ttl: 60 * Second, tags } })
          .handler(ctx => {
            ctx.header('cache-control', 'public, max-age=60')
            return 'catalog'
          })
      },
      { tagHeader: fastly },
    )

    const res = await app.request('/catalog', { headers: { authorization: 'Bearer x' } })

    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
    expect(tagOf(res)).toBe(null)
    expect(tags).toHaveBeenCalledTimes(0)
  })

  it("carries the entry's tags on a hit over the tag header an earlier hook wrote", async () => {
    const app = await start(catalog().define, {
      tagHeader: fastly,
      before: ctx => void ctx.header('surrogate-key', 'hook'),
    })

    expect(tagOf(await app.request('/catalog'))).toBe('catalog pets')

    const hit = await app.request('/catalog')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(tagOf(hit)).toBe('catalog pets')
  })

  it('leaves them off a hit and a 304 an earlier hook makes private', async () => {
    let requests = 0
    const app = await start(catalog().define, {
      tagHeader: fastly,
      before: ctx => {
        if (++requests > 1) {
          ctx.header('cache-control', 'private')
        }
      },
    })

    const miss = await app.request('/catalog')
    expect(tagOf(miss)).toBe('catalog pets')

    const hit = await app.request('/catalog')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('cache-control')).toBe('private')
    expect(tagOf(hit)).toBe(null)

    const revalidated = await app.request('/catalog', { headers: { 'if-none-match': miss.headers.get('etag')! } })
    expect(revalidated.status).toBe(304)
    expect(tagOf(revalidated)).toBe(null)
  })

  // The entry stands in for the error whole: it carries its own tags, or none.
  it('carries the tags of the stale entry, not those of the error it replaces', async () => {
    let failing = false
    const app = await start(
      router => {
        router
          .get('/shelf')
          .config({
            cache: {
              ttl: 60 * Second,
              staleIfError: 300 * Second,
              tags: req => {
                const shelf = req.header('x-shelf')
                return shelf === undefined ? [] : [`shelf:${shelf}`]
              },
            },
          })
          .handler(ctx => {
            if (failing) {
              ctx.status(503)
              ctx.header('surrogate-key', 'down')
              return 'down'
            }
            return 'shelf'
          })
      },
      { store: new MemoryHTTPCacheStore(), tagHeader: fastly },
    )

    expect(tagOf(await app.request('/shelf'))).toBe(null)
    age(100)
    failing = true

    const stale = await app.request('/shelf', { headers: { 'x-shelf': 'b' } })
    expect(stale.headers.get('x-cache')).toBe('STALE')
    expect(await stale.text()).toBe('shelf')
    expect(tagOf(stale)).toBe(null)
  })

  it('carries the tags of the stale entry on its 304, not those of the request', async () => {
    let failing = false
    const app = await start(
      router => {
        router
          .get('/shelf')
          .config({
            cache: { ttl: 60 * Second, staleIfError: 300 * Second, tags: req => [`shelf:${req.header('x-shelf')}`] },
          })
          .handler(ctx => {
            if (failing) {
              ctx.status(503)
              return 'down'
            }
            return 'shelf'
          })
      },
      { store: new MemoryHTTPCacheStore(), tagHeader: fastly },
    )

    const stored = await app.request('/shelf', { headers: { 'x-shelf': 'a' } })
    expect(tagOf(stored)).toBe('shelf:a')
    age(100)
    failing = true

    const stale = await app.request('/shelf', { headers: { 'x-shelf': 'b' } })
    expect(stale.headers.get('x-cache')).toBe('STALE')
    expect(tagOf(stale)).toBe('shelf:a')

    const revalidated = await app.request('/shelf', {
      headers: { 'x-shelf': 'b', 'if-none-match': stored.headers.get('etag')! },
    })
    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('x-cache')).toBe('STALE')
    expect(tagOf(revalidated)).toBe('shelf:a')
  })
})
