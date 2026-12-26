import { connect, type Socket } from 'node:net'
import { gzipSync } from 'node:zlib'

import { CaffeineIoC, token, type InjectionToken } from '@caffeinejs/di'
import { ErrConfiguration, Router, createWebApplication, type IContext } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { type Duration, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ErrCacheStoreTimeout,
  HTTPCaching,
  cachePlugin,
  type CacheControlOptions,
  type CacheErrorEvent,
  type CacheHitEvent,
  type CacheMissEvent,
  type CacheObserver,
  type HTTPCacheEntry,
  type HTTPCacheGetOptions,
  type HTTPCacheLease,
  type HTTPCacheLock,
  type HTTPCachePutOptions,
  type HTTPCacheRead,
  type HTTPCachingOptions,
} from '../index.js'
import { WatchedStore, counter, gate, turn, whenAborted } from '../latch.testkit.js'
import { lockKey } from '../lock.js'

class Recorder {
  readonly hits: CacheHitEvent[] = []
  readonly misses: CacheMissEvent[] = []
  readonly errors: CacheErrorEvent[] = []
  readonly failed = counter()
  /** The misses and stale-if-error replacements, in the order they were told. */
  readonly order: string[] = []
  readonly observer: CacheObserver = {
    onHit: event => this.hits.push(event),
    onMiss: event => {
      this.misses.push(event)
      this.order.push('miss')
    },
    onStaleIfError: () => this.order.push('stale-if-error'),
    onError: event => {
      this.errors.push(event)
      this.failed.tick()
    },
  }
}

/** One lock server for every replica of a test: a key is taken until its lease is released. */
class SharedLock implements HTTPCacheLock {
  /** Every `acquire` call. */
  readonly attempts = counter()
  /** Every `acquire` that found its key held and queued. */
  readonly waiting = counter()
  readonly releases = counter()
  readonly calls: { key: string; options: { signal: AbortSignal } }[] = []
  mode: 'grant' | 'reject' | 'hang' = 'grant'
  error: unknown = new Error('lock down')
  /** How the next release fails: rejecting later, when `settle` is called, or throwing at once. */
  releaseFailure: { error: unknown; sync: boolean; settle?: () => void } | undefined
  readonly #held = new Set<string>()
  readonly #queues = new Map<string, ((lease: HTTPCacheLease) => void)[]>()
  readonly #hanging: { key: string; resolve: (lease: HTTPCacheLease) => void }[] = []

  constructor(readonly log: string[] = []) {}

  acquire(key: string, options: { signal: AbortSignal }): Promise<HTTPCacheLease> {
    this.attempts.tick()
    this.calls.push({ key, options })

    if (this.mode === 'reject') {
      return Promise.reject(this.error)
    }

    // Ignores the signal, as a lock whose server is silent does.
    if (this.mode === 'hang') {
      return new Promise(resolve => this.#hanging.push({ key, resolve }))
    }

    if (!this.#held.has(key)) {
      this.#held.add(key)
      return Promise.resolve(this.#lease(key))
    }

    this.waiting.tick()
    const { signal } = options

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason)
        return
      }

      const queue = this.#queues.get(key) ?? []
      this.#queues.set(key, queue)

      const next = (lease: HTTPCacheLease) => {
        signal.removeEventListener('abort', onAbort)
        resolve(lease)
      }
      const onAbort = () => {
        queue.splice(queue.indexOf(next), 1)
        reject(signal.reason)
      }

      queue.push(next)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  #lease(key: string): HTTPCacheLease {
    return {
      release: (): Promise<void> => {
        this.releases.tick()
        this.log.push('release')

        const next = this.#queues.get(key)?.shift()
        if (next === undefined) {
          this.#held.delete(key)
        } else {
          next(this.#lease(key))
        }

        const failure = this.releaseFailure
        if (failure === undefined) {
          return Promise.resolve()
        }

        if (failure.sync) {
          throw failure.error
        }

        return new Promise<void>((_, reject) => {
          failure.settle = () => reject(failure.error)
        })
      },
    }
  }

  /** Resolves every `acquire` held by `hang` with a lease that holds its key, as `grant` gives. */
  grantLate(): void {
    for (const { key, resolve } of this.#hanging.splice(0)) {
      this.#held.add(key)
      resolve(this.#lease(key))
    }
  }
}

/** The one store the replicas of a test share: it logs its writes beside the lock's releases. */
class LoggedStore extends WatchedStore {
  readonly #holds = new Map<number, Promise<void>>()
  constructor(readonly log: string[]) {
    super()
  }

  /** Holds the answer of the `n`th `get` (from 1) until the returned function is called; the read itself is done at once. */
  holdRead(n: number): () => void {
    let free!: () => void
    this.#holds.set(n, new Promise<void>(resolve => (free = resolve)))
    return free
  }

  override async get(key: string, options?: HTTPCacheGetOptions): Promise<HTTPCacheRead> {
    const n = this.reads.count + 1
    const read = await super.get(key, options)
    await this.#holds.get(n)
    return read
  }

  override async put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions): Promise<void> {
    await super.put(key, entry, options)
    this.log.push('put')
  }
}

interface ReplicaOptions {
  store: LoggedStore
  lock?: HTTPCacheLock | InjectionToken<HTTPCacheLock>
  handler: (ctx: IContext) => unknown
  cache?: CacheControlOptions
  config?: Partial<HTTPCachingOptions>
  container?: CaffeineIoC
  lockTimeout?: Duration
  storeTimeout?: Duration
  /** Listens on a port, for a client that can leave. */
  listen?: boolean
  /** Registers on the application before the cache's install. */
  beforeCache?: (app: ReturnType<typeof createWebApplication>) => void
}

describe('a lock across replicas', () => {
  const closers: (() => Promise<unknown>)[] = []
  const gates: ReturnType<typeof gate>[] = []
  const sockets: Socket[] = []

  afterEach(async () => {
    vi.useRealTimers()
    for (const socket of sockets.splice(0)) {
      socket.destroy()
    }
    for (const g of gates.splice(0)) {
      g.open()
    }
    await Promise.all(closers.splice(0).map(close => close()))
  })

  function newGate() {
    const g = gate()
    gates.push(g)
    return g
  }

  async function replica(options: ReplicaOptions) {
    const rec = new Recorder()
    const router = new Router('')
    router
      .get('/data')
      .config({ cache: options.cache ?? { ttl: 60 * Second } })
      .handler(ctx => options.handler(ctx))

    const app = createWebApplication({
      adapter: node(),
      container: options.container ?? new CaffeineIoC({ decorators: false }),
    })
    options.beforeCache?.(app)
    app
      .use(
        HTTPCaching(b => {
          if (options.config !== undefined) {
            b.config(options.config)
          }
          b.store(options.store).observer(rec.observer)
          if (options.lock !== undefined) {
            b.lock(options.lock)
          }
          if (options.lockTimeout !== undefined) {
            b.lockTimeout(options.lockTimeout)
          }
          if (options.storeTimeout !== undefined) {
            b.storeTimeout(options.storeTimeout)
          }
        }),
      )
      .mount(router)
    closers.push(() => app.close())

    if (options.listen === true) {
      const { address } = await app.run({ host: '127.0.0.1', port: 0 })
      return { app, rec, port: address.port }
    }

    await app.bootstrap()
    return { app, rec, port: 0 }
  }

  async function rawGet(port: number): Promise<Socket> {
    const socket = connect({ host: '127.0.0.1', port })
    sockets.push(socket)
    await new Promise(resolve => socket.once('connect', resolve))
    socket.write('GET /data HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
    return socket
  }

  // The clock the lock's deadline and the flight's timer run on.
  function fakeClock() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  }

  // A handler timeout of one second answers the request, whatever the lock or the store is doing. The cache has no
  // `storeTimeout` here: a store call is bounded by nothing but the request.
  async function handlerTimeoutApp(
    lock: HTTPCacheLock,
    store: LoggedStore,
    cache: CacheControlOptions = { ttl: 60 * Second },
  ) {
    const rec = new Recorder()
    const ran = counter()
    const router = new Router('')
    router
      .get('/data')
      .config({ cache })
      .handler(() => {
        ran.tick()
        return { ok: true }
      })
    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
    app.server(() => ({ handlerTimeout: 1 * Second }))
    app
      .use(
        cachePlugin({
          store,
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
          observer: rec.observer,
          flights: new Map(),
          lockTimeout: 10 * Second,
          lock,
        }),
      )
      .mount(router)
    closers.push(() => app.close())
    await app.bootstrap()

    return { app, rec, ran }
  }

  it('runs the handler once for a miss on two replicas', async () => {
    const log: string[] = []
    const lock = new SharedLock(log)
    const store = new LoggedStore(log)
    const g = newGate()
    let calls = 0
    const handler = async () => {
      calls++
      await g.hold()
      return { n: calls }
    }
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler })

    const aLeader = a.app.request('/data')
    await g.seen
    const bLeader = b.app.request('/data')
    await lock.waiting.reached(1)
    const bFollowers = [b.app.request('/data'), b.app.request('/data')]
    // A's miss and reread, B's leader's miss, B's two followers.
    await store.reads.reached(5)
    await turn()

    g.open()
    const aResponse = await aLeader
    const bResponses = await Promise.all([bLeader, ...bFollowers])

    expect(calls).toBe(1)
    for (const response of [aResponse, ...bResponses]) {
      expect(await response.json()).toEqual({ n: 1 })
    }
    expect(bResponses.map(response => response.headers.get('x-cache'))).toEqual(['HIT', 'HIT', 'HIT'])
    expect(b.rec.hits.map(hit => hit.coalesced)).toEqual([true, true, true])
    expect(b.rec.misses).toEqual([])
  })

  it('runs the handler on a replica that waited when the holder stored nothing', async () => {
    const log: string[] = []
    const lock = new SharedLock(log)
    const store = new LoggedStore(log)
    const g = newGate()
    let calls = 0
    const handler = async () => {
      calls++
      await g.hold()
      if (calls === 1) {
        throw new Error('boom')
      }
      return { n: calls }
    }
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler })

    const aRequest = a.app.request('/data')
    await g.seen
    const bRequest = b.app.request('/data')
    await lock.waiting.reached(1)

    g.open()
    const aResponse = await aRequest
    const bResponse = await bRequest

    expect(aResponse.status).toBe(500)
    expect(bResponse.status).toBe(200)
    expect(await bResponse.json()).toEqual({ n: 2 })
    expect(bResponse.headers.get('x-cache')).toBe('MISS')
    expect(calls).toBe(2)
    expect(lock.releases.count).toBe(2)
    expect(b.rec.misses.map(miss => miss.reason)).toEqual(['absent'])
  })

  it('serves a replica the entry the holder wrote between its miss and taking the lock', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    let calls = 0
    const handler = async () => {
      calls++
      await g.hold()
      return { n: calls }
    }
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler })

    const aRequest = a.app.request('/data')
    await g.seen
    const next = store.reads.count + 1
    const free = store.holdRead(next)
    const bRequest = b.app.request('/data')
    await store.reads.reached(next)

    g.open()
    await aRequest
    await lock.releases.reached(1)
    free()
    const bResponse = await bRequest

    expect(bResponse.status).toBe(200)
    expect(bResponse.headers.get('x-cache')).toBe('HIT')
    expect(await bResponse.json()).toEqual({ n: 1 })
    expect(calls).toBe(1)
    expect(lock.attempts.count).toBe(2)
    expect(lock.waiting.count).toBe(0)
    expect(lock.releases.count).toBe(2)
    expect(b.rec.hits.map(hit => hit.coalesced)).toEqual([true])
    expect(b.rec.misses).toEqual([])
  })

  it('releases the lock only after the write settled', async () => {
    const log: string[] = []
    const lock = new SharedLock(log)
    const store = new LoggedStore(log)
    const a = await replica({ store, lock, handler: () => ({ ok: true }) })

    const response = await a.app.request('/data')

    expect(response.status).toBe(200)
    expect(log).toEqual(['put', 'release'])
  })

  it('releases the lock of a streamed answer only after its body ended and the write settled', async () => {
    const log: string[] = []
    const lock = new SharedLock(log)
    const body = newGate()
    const handler = async function* () {
      yield 'hello '
      await body.hold()
      yield 'world'
    }
    const a = await replica({ store: new LoggedStore(log), lock, handler })

    const response = await a.app.request('/data')
    const text = response.text()
    await body.seen
    await turn()
    expect(log).toEqual([])

    body.open()
    expect(await text).toBe('hello world')
    expect(log).toEqual(['put', 'release'])
  })

  // A client that reads slowly would otherwise keep the key from every replica until its download ends.
  it('releases the lock of a streamed answer at lockTimeout while its body is still sent', async () => {
    const lock = new SharedLock()
    const body = newGate()
    const handler = async function* () {
      yield 'hello '
      await body.hold()
      yield 'world'
    }
    const a = await replica({ store: new LoggedStore([]), lock, handler, lockTimeout: 5 * Second })
    fakeClock()

    const response = await a.app.request('/data')
    const text = response.text()
    await body.seen
    await vi.advanceTimersByTimeAsync(5 * Second - 1)
    expect(lock.releases.count).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(lock.releases.count).toBe(1)

    body.open()
    expect(await text).toBe('hello world')
    expect(lock.releases.count).toBe(1)
  })

  // Another replica would find neither the lock held nor the entry stored, and run the handler.
  it('keeps the lock until a streamed answer is written, though its client left once it had every byte', async () => {
    const lock = new SharedLock()
    const write = newGate()
    const store = new LoggedStore([])
    const put = store.put.bind(store)
    store.put = async (key, entry, options) => {
      await write.hold()
      return put(key, entry, options)
    }
    const left = counter()
    const a = await replica({
      store,
      lock,
      handler: () => new Blob(['hello']),
      beforeCache: app => {
        app.onRequestEnd(() => left.tick())
      },
      listen: true,
    })

    const socket = await rawGet(a.port)
    let received = ''
    await new Promise<void>(resolve => {
      socket.on('data', chunk => {
        received += chunk.toString()
        if (received.endsWith('\r\n\r\nhello')) {
          resolve()
        }
      })
    })
    await write.seen
    socket.destroy()
    await left.reached(1)
    await turn()
    expect(lock.releases.count).toBe(0)

    write.open()
    await lock.releases.reached(1)
    expect((await a.app.request('/data')).headers.get('x-cache')).toBe('HIT')
  })

  it('takes the lock under the hashed key, with a signal and nothing else', async () => {
    const lock = new SharedLock()
    const a = await replica({ store: new LoggedStore([]), lock, handler: () => ({ ok: true }) })

    await a.app.request('/data')

    expect(lock.calls).toEqual([{ key: lockKey(a.rec.misses[0].key), options: { signal: expect.any(AbortSignal) } }])
  })

  it('reports a lock that rejects and runs the handler', async () => {
    const lock = new SharedLock()
    lock.mode = 'reject'
    let calls = 0
    const a = await replica({ store: new LoggedStore([]), lock, handler: () => ({ n: ++calls }) })

    const response = await a.app.request('/data')

    expect(response.status).toBe(200)
    expect(response.headers.get('x-cache')).toBe('MISS')
    expect(calls).toBe(1)
    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
    expect(a.rec.errors[0].error).toBe(lock.error)
  })

  it('runs the leader and each request behind it when the lock does not answer by lockTimeout', async () => {
    const lock = new SharedLock()
    lock.mode = 'hang'
    const store = new LoggedStore([])
    let calls = 0
    const a = await replica({ store, lock, handler: () => ({ n: ++calls }), lockTimeout: 1 * Second })
    fakeClock()

    const leader = a.app.request('/data')
    await lock.attempts.reached(1)
    const followers = [a.app.request('/data'), a.app.request('/data')]
    await store.reads.reached(3)
    await turn()

    await vi.advanceTimersByTimeAsync(1 * Second)
    const responses = await Promise.all([leader, ...followers])

    expect(responses.map(response => response.status)).toEqual([200, 200, 200])
    expect(responses.map(response => response.headers.get('x-cache'))).toEqual(['MISS', 'MISS', 'MISS'])
    expect(calls).toBe(3)
    expect(lock.attempts.count).toBe(1)
    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
  })

  it('stops waiting at lockTimeout, not storeTimeout, for a lock that ignores its signal', async () => {
    const lock = new SharedLock()
    lock.mode = 'hang'
    let calls = 0
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ n: ++calls }),
      storeTimeout: 1 * Second,
      lockTimeout: 3 * Second,
    })
    fakeClock()

    const request = a.app.request('/data')
    await lock.attempts.reached(1)
    await vi.advanceTimersByTimeAsync(1 * Second)

    expect(a.rec.errors).toEqual([])
    expect(lock.calls[0].options.signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(2 * Second)
    const response = await request

    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
    expect(a.rec.errors[0].error).toBeInstanceOf(ErrCacheStoreTimeout)
    expect(lock.calls[0].options.signal.aborted).toBe(true)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-cache')).toBe('MISS')
    expect(calls).toBe(1)
  })

  it('gives back a lease the lock grants after the cache stopped waiting', async () => {
    const lock = new SharedLock()
    lock.mode = 'hang'
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      storeTimeout: 1 * Second,
      lockTimeout: 3 * Second,
    })
    fakeClock()

    const request = a.app.request('/data')
    await lock.attempts.reached(1)
    await vi.advanceTimersByTimeAsync(3 * Second)
    await request

    lock.grantLate()
    await lock.releases.reached(1)

    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
    expect(a.rec.errors[0].error).toBeInstanceOf(ErrCacheStoreTimeout)
    expect(lock.releases.count).toBe(1)
  })

  it('reports a release that fails once it settles, after the response', async () => {
    const lock = new SharedLock()
    const err = new Error('release failed')
    lock.releaseFailure = { error: err, sync: false }
    const a = await replica({ store: new LoggedStore([]), lock, handler: () => ({ ok: true }) })

    const response = await a.app.request('/data')

    expect(response.status).toBe(200)
    expect(response.headers.get('x-cache')).toBe('MISS')
    expect(a.rec.errors).toEqual([])

    lock.releaseFailure.settle!()
    await a.rec.failed.reached(1)

    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
    expect(a.rec.errors[0].error).toBe(err)
  })

  it('reports a failed release even when it settles after storeTimeout', async () => {
    const lock = new SharedLock()
    const err = new Error('release failed')
    lock.releaseFailure = { error: err, sync: false }
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      storeTimeout: 1 * Second,
    })
    fakeClock()

    const response = await a.app.request('/data')
    expect(response.status).toBe(200)

    await vi.advanceTimersByTimeAsync(2 * Second)
    expect(a.rec.errors).toEqual([])

    lock.releaseFailure.settle!()
    await a.rec.failed.reached(1)

    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
    expect(a.rec.errors[0].error).toBe(err)
  })

  it('never takes the lock for a request that staleWhileRevalidate lets be answered stale', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    let calls = 0
    const cache = { ttl: 1 * Second, staleWhileRevalidate: 60 * Second }
    const handler = () => ({ n: ++calls })
    const a = await replica({ store, lock, handler, cache })
    const b = await replica({ store, lock, handler, cache })

    await a.app.request('/data')
    expect(calls).toBe(1)

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 2 * Second)
    const attempts = lock.attempts.count
    const response = await b.app.request('/data')

    expect(response.status).toBe(200)
    expect(lock.attempts.count).toBe(attempts)
    expect(calls).toBe(2)
    expect(b.rec.misses.map(miss => miss.reason)).toEqual(['expired'])
  })

  // The server still runs the handler of a request whose client left. A leader waiting for the lock steps aside for
  // that run, and the requests behind it are answered by it, as behind any leader whose client left.
  it('answers the requests behind a waiting leader whose client left with the run its handler still makes', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    const entered = counter()
    let calls = 0
    const handler = async () => {
      calls++
      entered.tick()
      await g.hold()
      return { ok: true }
    }
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler, listen: true })

    const aRequest = a.app.request('/data')
    await g.seen
    const socket = await rawGet(b.port)
    await lock.waiting.reached(1)
    const follower = b.app.request('/data')
    await store.reads.reached(4)
    await turn()

    socket.destroy()
    await whenAborted(lock.calls[1].options.signal)
    await entered.reached(2)
    await turn()

    // A's run and the departed leader's; the follower waits on the latter, and no one takes the lock in its place.
    expect(b.rec.errors).toEqual([])
    expect(calls).toBe(2)
    expect(lock.attempts.count).toBe(2)

    g.open()
    const [aResponse, response] = await Promise.all([aRequest, follower])

    expect(aResponse.status).toBe(200)
    expect(response.headers.get('x-cache')).toBe('HIT')
    expect(b.rec.hits.map(hit => hit.coalesced)).toEqual([true])
    expect(calls).toBe(2)
  })

  // A handler timeout answers the request and its handler never runs, so no store hook is left to give the lease back.
  it('runs the handler on a replica that cannot take the coding the holder stored', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    let calls = 0
    const handler = async (ctx: IContext) => {
      calls++
      await g.hold()
      ctx.header('Content-Encoding', 'gzip')
      return gzipSync('coded')
    }
    const cache = { ttl: 60 * Second, key: () => 'coded' }
    const a = await replica({ store, lock, handler, cache })
    const b = await replica({ store, lock, handler, cache })

    const aRequest = a.app.request('/data', { headers: { 'accept-encoding': 'gzip' } })
    await g.seen
    const bRequest = b.app.request('/data', { headers: { 'accept-encoding': 'identity' } })
    await lock.waiting.reached(1)
    g.open()
    const [aResponse, bResponse] = await Promise.all([aRequest, bRequest])

    expect(aResponse.headers.get('x-cache')).toBe('MISS')
    expect(bResponse.headers.get('x-cache')).toBe('MISS')
    expect(calls).toBe(2)
    expect(b.rec.hits).toEqual([])
    expect(lock.releases.count).toBe(2)
  })

  it('runs the handler on a replica whose request wants more freshness than the holder stored', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    let calls = 0
    const handler = async () => {
      calls++
      await g.hold()
      return { n: calls }
    }
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler })

    const aRequest = a.app.request('/data')
    await g.seen
    const bRequest = b.app.request('/data', { headers: { 'cache-control': 'min-fresh=120' } })
    await lock.waiting.reached(1)
    g.open()
    const [, bResponse] = await Promise.all([aRequest, bRequest])

    expect(bResponse.headers.get('x-cache')).toBe('MISS')
    expect(await bResponse.json()).toEqual({ n: 2 })
    expect(calls).toBe(2)
    expect(b.rec.hits).toEqual([])
  })

  it('keeps the lease of a leader whose client left until its store hook gives it back', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    let signal: AbortSignal | undefined
    const handler = async (ctx: IContext) => {
      signal = ctx.signal
      await g.hold()
      return { ok: true }
    }
    const a = await replica({ store, lock, handler, listen: true })

    const socket = await rawGet(a.port)
    await g.seen
    socket.destroy()
    await whenAborted(signal!)
    await turn()

    expect(lock.releases.count).toBe(0)

    g.open()
    await lock.releases.reached(1)
    await turn()

    expect(lock.releases.count).toBe(1)
  })

  it('gives back a lease granted after a handler timeout answered, and runs no handler', async () => {
    const lock = new SharedLock()
    lock.mode = 'hang'
    const { app, ran } = await handlerTimeoutApp(lock, new LoggedStore([]))
    fakeClock()

    const request = app.request('/data')
    await lock.attempts.reached(1)
    await vi.advanceTimersByTimeAsync(1 * Second)
    const response = await request
    lock.grantLate()
    await turn()

    expect(response.status).toBe(503)
    expect(lock.releases.count).toBe(1)
    expect(ran.count).toBe(0)
  })

  it('ignores a release that resolves false, as one that found its lease lost does', async () => {
    const released = counter()
    const lock: HTTPCacheLock = {
      acquire: async () => ({
        release: async () => {
          released.tick()
          return false
        },
      }),
    }
    const { app, rec } = await replica({ store: new LoggedStore([]), lock, handler: () => ({ ok: true }) })

    const miss = await app.request('/data')
    await released.reached(1)
    await turn()
    const hit = await app.request('/data')

    expect(await miss.json()).toEqual({ ok: true })
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(released.count).toBe(1)
    expect(rec.errors).toEqual([])
  })

  // The timeout fires right after the cache heard of the lease, before the request went on with it.
  it('gives back the lease and leaves the store alone when a handler timeout answers as the lock grants it', async () => {
    const attempts = counter()
    const releases = counter()
    let grant!: () => void
    const granted = new Promise<HTTPCacheLease>(resolve => {
      grant = () => resolve({ release: async () => releases.tick() })
    })
    const lock: HTTPCacheLock = {
      acquire: () => {
        attempts.tick()
        return granted
      },
    }
    const store = new LoggedStore([])
    const { app, rec, ran } = await handlerTimeoutApp(lock, store)
    fakeClock()

    const request = app.request('/data')
    await attempts.reached(1)
    const timedOut = granted.then(() => {
      vi.advanceTimersByTime(1 * Second)
    })
    grant()
    await timedOut
    const response = await request
    await turn()

    expect(response.status).toBe(503)
    expect(releases.count).toBe(1)
    expect(store.reads.count).toBe(1)
    expect(store.writes.count).toBe(0)
    expect(ran.count).toBe(0)
    expect(rec.errors).toEqual([])
  })

  it('reports the miss before the stale entry that replaced a handler timeout answered while waiting for the lock', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const { app, rec } = await handlerTimeoutApp(lock, store, { ttl: 1 * Second, staleIfError: 60 * Second })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const primed = await app.request('/data')
    expect(primed.status).toBe(200)
    await lock.releases.reached(1)
    vi.setSystemTime(Date.now() + 2 * Second)
    const held = await lock.acquire(lockKey(rec.misses[0]!.key), { signal: new AbortController().signal })
    rec.order.length = 0

    const request = app.request('/data')
    await lock.waiting.reached(1)
    await vi.advanceTimersByTimeAsync(1 * Second)
    const response = await request
    await turn()

    expect(response.headers.get('x-cache')).toBe('STALE')
    expect(rec.order).toEqual(['miss', 'stale-if-error'])
    expect(rec.misses.map(miss => miss.reason)).toEqual(['absent', 'expired'])
    await held.release()
  })

  it('gives back the lease once when a handler timeout answers during the read after the lock', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const free = store.holdRead(2)
    const { app, rec, ran } = await handlerTimeoutApp(lock, store)
    fakeClock()

    const request = app.request('/data')
    await store.reads.reached(2)
    await vi.advanceTimersByTimeAsync(1 * Second)
    const response = await request
    free()
    await turn()

    expect(response.status).toBe(503)
    expect(lock.releases.count).toBe(1)
    expect(ran.count).toBe(0)
    expect(rec.errors).toEqual([])
  })

  // A send hook before the cache's that fails twice leaves the cache's store hook unrun, and with it the release.
  it('gives back the lease in onRequestEnd when a send hook before the cache fails twice', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const handler = () => ({ ok: true })
    const a = await replica({ store, lock, handler })
    const b = await replica({
      store,
      lock,
      handler,
      beforeCache: app => {
        app.onSend(() => {
          throw new Error('send hook')
        })
      },
    })

    const failed = await b.app.request('/data')
    await lock.releases.reached(1)

    expect(failed.status).toBe(500)
    expect(lock.releases.count).toBe(1)

    const response = await a.app.request('/data')

    expect(response.status).toBe(200)
    expect(lock.waiting.count).toBe(0)
  })

  it('takes the lock from the configuration when no .lock() is given', async () => {
    const lock = new SharedLock()
    const a = await replica({ store: new LoggedStore([]), config: { lock }, handler: () => ({ ok: true }) })

    await a.app.request('/data')

    expect(lock.attempts.count).toBe(1)
  })

  it('never tries the lock on a route with lock: false', async () => {
    const lock = new SharedLock()
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      cache: { ttl: 60 * Second, lock: false },
    })

    const response = await a.app.request('/data')

    expect(response.status).toBe(200)
    expect(lock.attempts.count).toBe(0)
  })

  it('takes the lock from .lock() over the one in the configuration', async () => {
    const lock = new SharedLock()
    const other = new SharedLock()
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      config: { lock: other },
    })

    await a.app.request('/data')

    expect(lock.attempts.count).toBe(1)
    expect(other.attempts.count).toBe(0)
  })

  it('resolves a lock token from the container, and refuses to start when it is bound to nothing', async () => {
    const lockToken = token<HTTPCacheLock>(Symbol('lock'))
    const lock = new SharedLock()
    const container = new CaffeineIoC({ decorators: false })
    container.bind(lockToken, t => t.toValue(lock))
    const a = await replica({ store: new LoggedStore([]), lock: lockToken, handler: () => ({ ok: true }), container })

    await a.app.request('/data')
    expect(lock.attempts.count).toBe(1)

    const unbound = replica({
      store: new LoggedStore([]),
      lock: token<HTTPCacheLock>(Symbol('unbound lock')),
      handler: () => ({ ok: true }),
    })
    await expect(unbound).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('contains a release that throws at once', async () => {
    const lock = new SharedLock()
    const err = new Error('release threw')
    lock.releaseFailure = { error: err, sync: true }
    const rec = new Recorder()
    const router = new Router('')
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second } })
      .handler(() => ({ ok: true }))
    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .use(
        cachePlugin({
          store: new LoggedStore([]),
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
          observer: rec.observer,
          flights: new Map(),
          lockTimeout: 1 * Second,
          lock,
        }),
      )
      .mount(router)
    closers.push(() => app.close())
    await app.bootstrap()

    const response = await app.request('/data')
    await rec.failed.reached(1)

    expect(response.status).toBe(200)
    expect(rec.errors).toHaveLength(1)
    expect(rec.errors[0].operation).toBe('lock')
    expect(rec.errors[0].error).toBe(err)
  })
})
