import { PassThrough, Readable } from 'node:stream'
import { gunzipSync, gzipSync } from 'node:zlib'

import { CaffeineIoC } from '@caffeinejs/di'
import { type IContext, Router, SSE, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  type CacheControlOptions,
  type CacheErrorEvent,
  type CacheHitEvent,
  type CacheSkipEvent,
  type CacheStoreEvent,
  HTTPCaching,
  type HTTPCacheEntry,
  type HTTPCacheGetOptions,
  type HTTPCachePutOptions,
  type HTTPCacheRead,
  type HTTPCachingOptions,
} from '../index.js'
import { WatchedStore, counter, gate, turn } from '../latch.testkit.js'

const bytes = (text: string) => new TextEncoder().encode(text)

/** A body the test sends chunk by chunk, of a length nobody declared. */
function manual() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const cancelled = counter()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel: () => cancelled.tick(),
  })

  return {
    body,
    cancelled,
    send: (text: string) => controller.enqueue(bytes(text)),
    end: () => controller.close(),
    fail: (error: Error) => controller.error(error),
  }
}

/** Whether `promise` has settled by now. */
function watched<T>(promise: Promise<T>) {
  const state = { settled: false, promise }
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  )
  return state
}

/** A store whose writes wait to be let go. */
class HeldWrites extends WatchedStore {
  readonly held = gate()

  override async put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions): Promise<void> {
    await this.held.hold()
    return super.put(key, entry, options)
  }
}

describe('a streamed answer on a cached route', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await close?.()
    close = undefined
  })

  /** One cached route, whose n-th handler run answers with the n-th of `answers`, the last one from then on. */
  async function start(
    answers: ((ctx: IContext) => unknown)[],
    options: {
      cache?: CacheControlOptions
      caching?: HTTPCachingOptions
      store?: WatchedStore
      /** Registers on the application after the cache's install. */
      afterCache?: (app: ReturnType<typeof createWebApplication>) => void
    } = {},
  ) {
    const store = options.store ?? new WatchedStore()
    const runs = counter()
    const ended = counter()
    const skips: CacheSkipEvent[] = []
    const skipped = counter()
    const hits: CacheHitEvent[] = []
    const stores: CacheStoreEvent[] = []
    const errors: CacheErrorEvent[] = []

    const router = new Router('')
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second, ...options.cache } })
      .handler(ctx => {
        runs.tick()
        return answers[Math.min(runs.count, answers.length) - 1](ctx) as never
      })

    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .onRequestEnd(() => ended.tick())
      .use(
        HTTPCaching({
          store,
          observer: {
            onSkip: event => {
              skips.push(event)
              skipped.tick()
            },
            onHit: event => void hits.push(event),
            onStore: event => void stores.push(event),
            onError: event => void errors.push(event),
          },
          ...options.caching,
        }),
      )
    options.afterCache?.(app)
    app.mount(router)
    close = () => app.close()
    await app.bootstrap()

    const get = (init?: RequestInit) => app.request('/data', init)
    /** A second request, sent once the first is running, and waiting on it from here on. */
    const follow = async (count = 1) => {
      const reads = store.reads.count
      const followers = Array.from({ length: count }, () => watched(get()))
      await store.reads.reached(reads + count)
      await turn()
      return followers
    }

    return { app, store, runs, ended, skips, skipped, hits, stores, errors, get, follow }
  }

  it.each([
    ['a Node stream', () => Readable.from(['hello ', 'world'])],
    [
      'a web stream',
      () =>
        new ReadableStream({
          start(c) {
            c.enqueue(bytes('hello '))
            c.enqueue(bytes('world'))
            c.close()
          },
        }),
    ],
    ['a Response', () => new Response('hello world', { headers: { 'content-type': 'application/octet-stream' } })],
    ['a Blob', () => new Blob(['hello world'])],
    [
      // Its chunks are text: a stream read with an encoding.
      'a Node stream with an encoding',
      () => {
        const text = new PassThrough({ encoding: 'utf8' })
        text.write('hello ')
        text.write('world')
        text.end()
        return text
      },
    ],
    [
      'a generator',
      async function* () {
        yield bytes('hello ')
        yield bytes('world')
      },
    ],
  ])('is stored and served to the requests that follow: %s', async (_name, answer) => {
    const { get, runs, skips } = await start([answer])

    const miss = await get()
    const missed = await miss.text()
    const hit = await get()

    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect([missed, await hit.text()]).toEqual(['hello world', 'hello world'])
    expect(miss.headers.get('content-type')).toBe('application/octet-stream')
    expect(hit.headers.get('content-type')).toBe('application/octet-stream')
    expect(runs.count).toBe(1)
    expect(skips).toEqual([])

    // The head of the first answer has gone before its body is known: nothing in it speaks for the entry.
    expect([miss.headers.get('etag'), miss.headers.get('last-modified')]).toEqual([null, null])
    expect(hit.headers.get('etag')).toBeNull()

    const revalidated = await get({ headers: { 'if-modified-since': hit.headers.get('last-modified')! } })
    expect(revalidated.status).toBe(304)
  })

  it("keeps the handler's own ETag, and answers 304 against it", async () => {
    const { get } = await start([
      ctx => {
        ctx.header('etag', '"v1"')
        return Readable.from(['hello'])
      },
    ])

    await (await get()).text()
    const hit = await get()
    const revalidated = await get({ headers: { 'if-none-match': '"v1"' } })

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('etag')).toBe('"v1"')
    expect(revalidated.status).toBe(304)
  })

  // A download shows its progress, and a client sees that it was cut, by the length.
  it('is sent with the length it declares, on the miss as on the hit', async () => {
    const { app } = await start([() => new Blob(['x'.repeat(1000)])])
    const { address } = await app.run({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${address.port}/data`

    const miss = await fetch(url)
    await miss.text()
    const hit = await fetch(url)
    await hit.text()

    expect([miss.headers.get('x-cache'), miss.headers.get('content-length')]).toEqual(['MISS', '1000'])
    expect([hit.headers.get('x-cache'), hit.headers.get('content-length')]).toEqual(['HIT', '1000'])
  })

  it('holds the requests behind it until its whole body is stored, then serves them the entry', async () => {
    const source = manual()
    const { get, follow, runs, hits } = await start([() => source.body])

    source.send('hello ')
    const leader = await get()
    const [follower] = await follow()
    await turn()
    expect(follower.settled).toBe(false)

    source.send('world')
    source.end()
    expect(await leader.text()).toBe('hello world')

    const res = await follower.promise
    expect(res.headers.get('x-cache')).toBe('HIT')
    expect(await res.text()).toBe('hello world')
    expect(hits.map(hit => hit.coalesced)).toEqual([true])
    expect(runs.count).toBe(1)
  })

  it.each([
    [10, 'HIT', []],
    [11, 'MISS', ['entry-too-large', 'entry-too-large']],
  ])('of %i bytes under a maxEntrySize of 10 goes out whole, and is then a %s', async (size, status, reasons) => {
    const text = 'x'.repeat(size)
    const { get, skips, store } = await start([() => Readable.from([text.slice(0, 6), text.slice(6)])], {
      caching: { maxEntrySize: 10 },
    })

    const first = await (await get()).text()
    const second = await get()

    expect(first).toBe(text)
    expect(second.headers.get('x-cache')).toBe(status)
    expect(await second.text()).toBe(text)
    expect(skips.map(skip => skip.reason)).toEqual(reasons)
    for (const skip of skips) {
      expect(skip).not.toHaveProperty('size')
    }
    expect(store.writes.count).toBe(status === 'HIT' ? 1 : 0)
  })

  it('reports once that it was not stored, when its client leaves after it passed the limit', async () => {
    const source = manual()
    const { get, skips, skipped } = await start([() => source.body], { caching: { maxEntrySize: 10 } })

    source.send('x'.repeat(11))
    const reader = (await get()).body!.getReader()
    await reader.read()
    await skipped.reached(1)
    await reader.cancel()
    await source.cancelled.reached(1)

    expect(skips.map(skip => skip.reason)).toEqual(['entry-too-large'])
  })

  // Such a request keeps no state of its own on a route without tags.
  it('is stored when it answers a request that asked for a fresh one, on a route without tags', async () => {
    const { get, store } = await start([() => Readable.from(['first']), () => Readable.from(['second'])])
    await (await get()).text()

    await (await get({ headers: { 'cache-control': 'no-cache' } })).text()

    const hit = await get()
    expect([hit.headers.get('x-cache'), await hit.text()]).toEqual(['HIT', 'second'])
    expect(store.writes.count).toBe(2)
  })

  it('goes on whole after it passes the limit midway', async () => {
    const { get, skips, store } = await start([() => Readable.from(['x'.repeat(8), 'y'.repeat(8), 'z'.repeat(8)])], {
      caching: { maxEntrySize: 10 },
    })

    expect(await (await get()).text()).toBe('x'.repeat(8) + 'y'.repeat(8) + 'z'.repeat(8))

    expect(skips.map(skip => skip.reason)).toEqual(['entry-too-large'])
    expect(store.writes.count).toBe(0)
  })

  it('reports what it stored once, with its size in bytes', async () => {
    const { get, stores } = await start([() => Readable.from(['caf', 'é'])])

    await (await get()).text()
    await (await get()).text()

    expect(stores).toMatchObject([{ route: { url: '/data' }, size: 5, ttl: 60 * Second }])
  })

  // Each would otherwise hold a copy of its own of an answer just seen to be too large.
  it('lets the requests behind it go once it passes the limit, and those copy nothing', async () => {
    const source = manual()
    const large = () => Readable.from(['x'.repeat(8), 'x'.repeat(8)])
    const { get, follow, runs, skips, store } = await start([() => source.body, large], {
      caching: { maxEntrySize: 10 },
    })

    source.send('x')
    const leader = await get()
    const reader = leader.body!.getReader()
    await reader.read()
    const followers = await follow(3)
    source.send('x'.repeat(11))
    await reader.read()

    // The first body is still open.
    const answers = await Promise.all(followers.map(follower => follower.promise))
    expect(await Promise.all(answers.map(res => res.text()))).toEqual(Array(3).fill('x'.repeat(16)))
    source.end()
    await reader.read()

    expect(runs.count).toBe(4)
    expect(skips.map(skip => skip.reason)).toEqual(['entry-too-large', 'stream', 'stream', 'stream'])
    expect(store.writes.count).toBe(0)
  })

  it('that declares a length over the limit is never copied, keeps its length and holds nobody', async () => {
    const source = manual()
    const { get, runs, skips } = await start(
      [() => new Response(source.body, { headers: { 'content-length': '11' } }), () => 'second'],
      { caching: { maxEntrySize: 10 } },
    )

    source.send('x')
    const first = await get()

    expect(skips).toEqual([
      { route: expect.objectContaining({ url: '/data' }), key: expect.any(String), reason: 'entry-too-large' },
    ])
    expect(first.headers.get('content-length')).toBe('11')
    expect(await (await get()).text()).toBe('second')
    expect(runs.count).toBe(2)

    source.send('x'.repeat(10))
    source.end()
    expect(await first.text()).toBe('x'.repeat(11))
  })

  // The end a cancelled reader sees looks like the end of the body: stored, it would be served cut to everyone.
  it('stores nothing when its client leaves midway, and lets the requests behind it run the handler', async () => {
    const source = manual()
    const { get, follow, runs, skips, skipped, store } = await start([() => source.body, () => 'second'])

    source.send('hello ')
    const leader = await get()
    const reader = leader.body!.getReader()
    await reader.read()
    const [follower] = await follow()
    await reader.cancel()
    await skipped.reached(1)
    await source.cancelled.reached(1)

    expect(await (await follower.promise).text()).toBe('second')
    expect(runs.count).toBe(2)
    expect(skips.map(skip => skip.reason)).toEqual(['stream'])
    // The follower's own answer, a string.
    expect(store.writes.count).toBe(1)
    expect(await (await get()).text()).toBe('second')
  })

  it('stores nothing when its source fails midway, and lets the requests behind it run the handler', async () => {
    const source = manual()
    const { get, follow, runs, skips, store } = await start([() => source.body, () => 'second'])

    source.send('hello ')
    const leader = await get()
    const [follower] = await follow()
    source.fail(new Error('upstream gone'))

    await expect(leader.text()).rejects.toThrow()
    expect(await (await follower.promise).text()).toBe('second')
    expect(runs.count).toBe(2)
    expect(skips.map(skip => skip.reason)).toEqual(['stream'])
    expect(store.writes.count).toBe(1)
  })

  // The policy describes the answer the route caches: kept on the error that replaced it, it would let a browser keep that.
  it.each<[string, () => unknown]>([
    [
      'a web stream',
      () =>
        new ReadableStream({
          pull() {
            throw new Error('gone')
          },
        }),
    ],
    [
      'a Node stream',
      () =>
        new Readable({
          read() {
            this.destroy(new Error('gone'))
          },
        }),
    ],
  ])('lets no cache keep the 500 of %s that fails before its first chunk', async (_kind, answer) => {
    const { get, stores } = await start([answer], { cache: { privacy: 'public' } })

    const res = await get()

    expect(res.status).toBe(500)
    expect(res.headers.get('cache-control')).toBe(null)
    expect(stores).toEqual([])
  })

  // The last two are what the route's policy could write itself.
  it.each(['no-store', 'private, max-age=60', 'public, max-age=60'])(
    "keeps the handler's own Cache-Control, %s, on the 500 of a stream that fails before its first chunk",
    async own => {
      const { get } = await start(
        [
          ctx => {
            ctx.header('cache-control', own)
            return new ReadableStream({
              pull() {
                throw new Error('gone')
              },
            })
          },
        ],
        { cache: { privacy: 'public' } },
      )

      const res = await get()

      expect([res.status, res.headers.get('cache-control')]).toEqual([500, own])
    },
  )

  it('stores nothing when it ends short of the length it declares', async () => {
    const { get, skips, store } = await start([
      ctx => {
        ctx.header('content-length', '10')
        return Readable.from(['short'])
      },
    ])

    expect(await (await get()).text()).toBe('short')
    const second = await get()
    await second.text()

    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(skips.map(skip => skip.reason)).toEqual(['stream', 'stream'])
    expect(store.writes.count).toBe(0)
  })

  it('ends once its entry is written, so a request sent after it is a hit', async () => {
    const store = new HeldWrites()
    const { get } = await start([() => Readable.from(['hello'])], { store })

    const text = watched((await get()).text())
    await store.held.seen
    await turn()
    expect(text.settled).toBe(false)

    store.held.open()
    expect(await text.promise).toBe('hello')
    expect((await get()).headers.get('x-cache')).toBe('HIT')
  })

  it('goes out whole when its entry cannot be written, and the failure is reported', async () => {
    const failure = new Error('store down')
    const store = new WatchedStore()
    vi.spyOn(store, 'put').mockRejectedValue(failure)
    const { get, errors } = await start([() => Readable.from(['hello'])], { store })

    expect(await (await get()).text()).toBe('hello')

    expect(errors.map(event => event.operation)).toEqual(['put'])
    expect(errors[0].error).toBe(failure)
  })

  // The client has the last byte it was promised before the write is over.
  it('serves the entry to a request sent once the client has every byte, while the write still runs', async () => {
    const store = new HeldWrites()
    const { app, follow, runs, ended } = await start([() => new Blob(['hello'])], { store })
    const { address } = await app.run({ port: 0, host: '127.0.0.1' })

    expect(await (await fetch(`http://127.0.0.1:${address.port}/data`)).text()).toBe('hello')
    await store.held.seen
    const [follower] = await follow()
    expect(follower.settled).toBe(false)
    store.held.open()

    const res = await follower.promise
    expect(res.headers.get('x-cache')).toBe('HIT')
    expect(await res.text()).toBe('hello')
    expect(runs.count).toBe(1)
    await ended.reached(2)
  })

  it('is hidden by an eviction of its tag while it was sent', async () => {
    const source = manual()
    const { get, store } = await start([() => source.body, () => 'fresh'], { cache: { tags: ['pets'] } })

    source.send('old ')
    const leader = await get()
    await store.evictByTag('pets')
    source.send('body')
    source.end()
    expect(await leader.text()).toBe('old body')
    expect(store.writes.count).toBe(1)

    const next = await get()
    expect(next.headers.get('x-cache')).toBe('MISS')
    expect(await next.text()).toBe('fresh')
  })

  it('is stored as it was sent when its source writes every chunk into one buffer', async () => {
    const buffer = new Uint8Array(5)
    const taken = [gate(), gate()]
    const { get } = await start([
      async function* () {
        buffer.set(bytes('first'))
        yield buffer
        await taken[0].hold()
        buffer.set(bytes('other'))
        yield buffer
        await taken[1].hold()
        buffer.fill(0)
      },
    ])

    const reader = (await get()).body!.getReader()
    for (const [i, expected] of ['first', 'other'].entries()) {
      const { value } = await reader.read()
      expect(new TextDecoder().decode(value)).toBe(expected)
      taken[i].open()
    }
    expect((await reader.read()).done).toBe(true)

    const hit = await get()
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(await hit.text()).toBe('firstother')
  })

  it('is stored whole when it comes in many small chunks, empty ones among them', async () => {
    const sent = Uint8Array.from({ length: 70_000 }, (_, i) => i % 251)
    const { get } = await start([
      async function* () {
        for (let i = 0; i < sent.length; i++) {
          yield sent.subarray(i, i + 1)
          if (i % 1000 === 0) {
            yield new Uint8Array(0)
          }
        }
      },
    ])

    await (await get()).arrayBuffer()
    const hit = await get()

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(Buffer.compare(Buffer.from(await hit.arrayBuffer()), sent)).toBe(0)
  })

  it('holds nobody when it is an event stream, which writes its own Cache-Control', async () => {
    const open = gate()
    const { get, runs, skips, store } = await start([
      () =>
        SSE(async function* () {
          yield { data: 'one' }
          await open.hold()
        }),
      () => 'second',
    ])

    const first = await get()
    const second = await get()

    expect(await second.text()).toBe('second')
    expect(runs.count).toBe(2)
    expect(skips).toEqual([])
    expect(store.writes.count).toBe(1)
    open.open()
    await first.text()
  })

  it('has the age of its head, not of the end of its body', async () => {
    const source = manual()
    const { get } = await start([() => source.body])
    vi.useFakeTimers({ toFake: ['Date'] })

    source.send('hello')
    const leader = await get()
    vi.setSystemTime(Date.now() + 5 * Second)
    source.end()
    await leader.text()

    const hit = await get()
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('age')).toBe('5')
  })

  it('is stored however slow its client, and a request lockTimeout let go stores nothing of its own', async () => {
    const source = manual()
    const { get, follow, store, runs } = await start([() => source.body, () => Readable.from(['second'])], {
      caching: { lockTimeout: 1 * Second },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    source.send('first')
    const leader = await get()
    const [follower] = await follow()
    await vi.advanceTimersByTimeAsync(999)
    expect(follower.settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(await (await follower.promise).text()).toBe('second')
    expect(store.writes.count).toBe(0)

    source.end()
    expect(await leader.text()).toBe('first')
    expect(store.writes.count).toBe(1)
    expect(runs.count).toBe(2)
    expect(await (await get()).text()).toBe('first')
  })

  it('stores nothing of a request that waited and found the entry gone', async () => {
    class LosesEntries extends WatchedStore {
      override async get(key: string, options?: HTTPCacheGetOptions): Promise<HTTPCacheRead> {
        const { versions } = await super.get(key, options)
        return { versions }
      }
    }
    const source = manual()
    const store = new LosesEntries()
    const { get, follow, runs } = await start([() => source.body, () => Readable.from(['second'])], { store })

    source.send('fi')
    const leader = await get()
    const [follower] = await follow()
    source.send('rst')
    source.end()
    await leader.text()

    expect(await (await follower.promise).text()).toBe('second')
    expect(runs.count).toBe(2)
    expect(store.writes.count).toBe(1)
  })

  it('is left unread by a HEAD, which keeps its length and stores nothing', async () => {
    const read = vi.fn<() => void>()
    const { app, get, skips, store } = await start([
      ctx => {
        const file = Readable.from(['hello'])
        const original = file.read.bind(file)
        file.read = size => {
          read()
          return original(size) as unknown
        }
        ctx.header('content-length', '5')
        return file
      },
    ])

    const { address } = await app.run({ port: 0, host: '127.0.0.1' })
    const head = await fetch(`http://127.0.0.1:${address.port}/data`, { method: 'HEAD' })
    await turn()

    expect(head.headers.get('content-length')).toBe('5')
    expect(read).not.toHaveBeenCalled()
    expect(skips.map(skip => skip.reason)).toEqual(['stream'])
    expect(store.writes.count).toBe(0)

    const res = await get()
    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(await res.text()).toBe('hello')
  })

  // The first client would be sent the text, and every one after it an empty body.
  it('is stored as it was sent when an earlier onSend hook turned its bytes into text', async () => {
    const { app } = await start([() => new Blob(['café'])], {
      afterCache: app =>
        app.onSend((_ctx, payload) => {
          if (!(payload instanceof ReadableStream)) {
            return undefined
          }
          const decoder = new TextDecoder()
          const upperCase = new TransformStream({
            transform(chunk, controller) {
              controller.enqueue(decoder.decode(chunk, { stream: true }).toUpperCase())
            },
          })
          return payload.pipeThrough(upperCase)
        }),
    })
    const { address } = await app.run({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${address.port}/data`

    const miss = await fetch(url)
    expect(await miss.text()).toBe('CAFÉ')
    const hit = await fetch(url)

    expect([miss.headers.get('x-cache'), hit.headers.get('x-cache')]).toEqual(['MISS', 'HIT'])
    expect(await hit.text()).toBe('CAFÉ')
  })

  it('ends at storeTimeout when its write is never answered, and lets the requests behind it run the handler', async () => {
    const store = new WatchedStore()
    const asked = gate()
    vi.spyOn(store, 'put').mockImplementationOnce(() => asked.hold())
    const { get, follow, runs, errors } = await start([() => Readable.from(['hello']), () => 'second'], {
      store,
      caching: { storeTimeout: 1 * Second },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const text = watched((await get()).text())
    await asked.seen
    const [follower] = await follow()
    await vi.advanceTimersByTimeAsync(999)
    expect([text.settled, follower.settled]).toEqual([false, false])
    await vi.advanceTimersByTimeAsync(1)

    expect(await text.promise).toBe('hello')
    expect(await (await follower.promise).text()).toBe('second')
    expect(runs.count).toBe(2)
    expect(errors.map(event => event.operation)).toEqual(['put'])
  })

  it('is stored whole when its chunks are larger than what the copy holds them in', async () => {
    const sizes = [100_000, 1, 65_535, 65_536, 65_537, 200_000, 7]
    const chunks = sizes.map((size, n) => Uint8Array.from({ length: size }, (_, i) => (i * 7 + n) % 251))
    const { get } = await start([() => Readable.from(chunks)])

    await (await get()).arrayBuffer()
    const hit = await get()

    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(Buffer.compare(Buffer.from(await hit.arrayBuffer()), Buffer.concat(chunks))).toBe(0)
  })

  it('stores nothing when it goes past the length it declares', async () => {
    const { get, skips, store } = await start([
      ctx => {
        ctx.header('content-length', '5')
        return Readable.from(['hello', 'world'])
      },
    ])

    await (await get()).text()
    const second = await get()
    await second.text()

    expect(second.headers.get('x-cache')).toBe('MISS')
    expect(skips.map(skip => skip.reason)).toEqual(['stream', 'stream'])
    expect(store.writes.count).toBe(0)
  })

  it('replaces the entry when it answers a request that asked for a fresh one', async () => {
    const { get } = await start([() => Readable.from(['first']), () => Readable.from(['second'])], {
      cache: { tags: ['pets'] },
    })
    await (await get()).text()

    await (await get({ headers: { 'cache-control': 'no-cache' } })).text()

    const hit = await get()
    expect([hit.headers.get('x-cache'), await hit.text()]).toEqual(['HIT', 'second'])
  })

  it('that sets a cookie is not stored, and says why', async () => {
    const { get, skips, store } = await start([
      ctx => {
        ctx.cookie('session', 'one')
        return Readable.from(['hello'])
      },
    ])

    expect(await (await get()).text()).toBe('hello')

    expect(skips.map(skip => skip.reason)).toEqual(['set-cookie'])
    expect(store.writes.count).toBe(0)
  })

  it('is not stored, and says why, when the versions of its tags are unknown', async () => {
    const store = new WatchedStore()
    vi.spyOn(store, 'get').mockRejectedValue(new Error('store down'))
    const { get, skips } = await start([() => Readable.from(['hello'])], { store, cache: { tags: ['pets'] } })

    expect(await (await get()).text()).toBe('hello')

    expect(skips.map(skip => skip.reason)).toEqual(['unknown-tag-versions'])
    expect(store.writes.count).toBe(0)
  })

  // Stored, its coded bytes would be served to a client that cannot decode them.
  it('that is coded is not stored, and says why, on a route that does not vary on the coding', async () => {
    const { get, skips, store } = await start([
      () => new Response(new Blob([gzipSync('hello')]).stream(), { headers: { 'content-encoding': 'gzip' } }),
    ])

    const coded = await get({ headers: { 'accept-encoding': 'gzip' } })
    expect(gunzipSync(Buffer.from(await coded.arrayBuffer())).toString()).toBe('hello')

    expect(skips.map(skip => skip.reason)).toEqual(['uncovered-vary'])
    expect(store.writes.count).toBe(0)
  })
})
