import { connect, type Socket } from 'node:net'

import { CaffeineIoC, token, type InjectionToken } from '@caffeinejs/di'
import { ErrConfiguration, Router, createWebApplication, type IContext } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { type Duration, Hour, Millisecond, Second } from '@caffeinejs/std/duration'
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
  type HTTPCacheLock,
  type HTTPCachePutOptions,
  type HTTPCachingOptions,
} from '../index.js'
import { WatchedStore, counter, gate, turn, whenAborted } from '../latch.testkit.js'
import { lockKey } from '../lock.js'

class Recorder {
  readonly hits: CacheHitEvent[] = []
  readonly misses: CacheMissEvent[] = []
  readonly errors: CacheErrorEvent[] = []
  readonly failed = counter()
  readonly observer: CacheObserver = {
    onHit: event => this.hits.push(event),
    onMiss: event => this.misses.push(event),
    onError: event => {
      this.errors.push(event)
      this.failed.tick()
    },
  }
}

/** One lock server for every replica of a test: a key is taken until its lease is released. */
class SharedLock implements HTTPCacheLock {
  readonly attempts = counter()
  readonly refusals = counter()
  readonly releases = counter()
  readonly calls: { key: string; ttl: Duration }[] = []
  mode: 'grant' | 'reject' | 'hang' = 'grant'
  error: unknown = new Error('lock down')
  /** How the next release fails: rejecting later, when `settle` is called, or throwing at once. */
  releaseFailure: { error: unknown; sync: boolean; settle?: () => void } | undefined
  /** A released key stays taken, as when another replica took it right after. */
  keepOnRelease = false
  /** Refusals wait for `refuseNow()`, as from a lock server slow to answer. */
  deferRefusals = false
  /** Attempts wait for this before the key is looked at, as from a lock server slow to answer. */
  arrival: Promise<void> | undefined
  readonly #held = new Set<string>()
  readonly #waiting: (() => void)[] = []

  constructor(readonly log: string[] = []) {}

  tryAcquire(key: string, options: { ttl: Duration; signal?: AbortSignal }) {
    this.attempts.tick()
    this.calls.push({ key, ttl: options.ttl })

    if (this.mode === 'reject') {
      return Promise.reject(this.error)
    }

    if (this.mode === 'hang') {
      return new Promise<undefined>(resolve => this.#waiting.push(() => resolve(undefined)))
    }

    const arrival = this.arrival
    return arrival === undefined ? this.#answer(key) : arrival.then(() => this.#answer(key))
  }

  #answer(key: string) {
    if (this.#held.has(key)) {
      this.refusals.tick()
      if (this.deferRefusals) {
        return new Promise<undefined>(resolve => this.#waiting.push(() => resolve(undefined)))
      }
      return Promise.resolve(undefined)
    }

    this.#held.add(key)
    return Promise.resolve({
      release: (): Promise<void> => {
        this.releases.tick()
        this.log.push('release')
        if (!this.keepOnRelease) {
          this.#held.delete(key)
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
    })
  }

  /** Answers every attempt held by `hang` or `deferRefusals`: refused. */
  refuseNow(): void {
    for (const answer of this.#waiting.splice(0)) {
      answer()
    }
  }
}

/** The one store the replicas of a test share: it logs its writes beside the lock's releases. */
class LoggedStore extends WatchedStore {
  constructor(readonly log: string[]) {
    super()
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
  /** Collects each request's signal, in arrival order. */
  signals?: AbortSignal[]
  /** Listens on a port, for a client that can leave. */
  listen?: boolean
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
    app
      .onRequest(ctx => {
        options.signals?.push(ctx.signal)
      })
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

  // The clock the lock wait reads and sleeps on: a refused leader makes one attempt and one read, then pauses until
  // the test moves it.
  function fakeClock() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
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
    fakeClock()

    const aLeader = a.app.request('/data')
    await g.seen
    const aFollower = a.app.request('/data')
    const bLeader = b.app.request('/data')
    await lock.refusals.reached(1)
    const bFollowers = [b.app.request('/data'), b.app.request('/data')]
    await store.reads.reached(7)
    await turn()

    g.open()
    const aResponses = await Promise.all([aLeader, aFollower])
    await vi.advanceTimersByTimeAsync(100 * Millisecond)
    const bResponses = await Promise.all([bLeader, ...bFollowers])

    expect(calls).toBe(1)
    for (const response of [...aResponses, ...bResponses]) {
      expect(await response.json()).toEqual({ n: 1 })
    }
    expect(aResponses.map(response => response.headers.get('x-cache'))).toEqual(['MISS', 'HIT'])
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
    fakeClock()

    const aRequest = a.app.request('/data')
    await g.seen
    const bRequest = b.app.request('/data')
    await lock.refusals.reached(1)
    await turn()

    g.open()
    const aResponse = await aRequest
    await vi.advanceTimersByTimeAsync(100 * Millisecond)
    const bResponse = await bRequest

    expect(aResponse.status).toBe(500)
    expect(bResponse.status).toBe(200)
    expect(await bResponse.json()).toEqual({ n: 2 })
    expect(bResponse.headers.get('x-cache')).toBe('MISS')
    expect(calls).toBe(2)
    expect(lock.releases.count).toBe(2)
    expect(b.rec.misses.map(miss => miss.reason)).toEqual(['absent'])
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

  it('takes the lease under the hashed key for lockTimeout', async () => {
    const lock = new SharedLock()
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      lockTimeout: 3 * Second,
    })

    await a.app.request('/data')

    expect(lock.calls).toEqual([{ key: lockKey(a.rec.misses[0].key), ttl: 3 * Second }])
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

  it('gives up on a lock that never answers after storeTimeout', async () => {
    const lock = new SharedLock()
    lock.mode = 'hang'
    let calls = 0
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ n: ++calls }),
      storeTimeout: 1 * Second,
    })
    fakeClock()

    const request = a.app.request('/data')
    await lock.attempts.reached(1)
    await vi.advanceTimersByTimeAsync(1 * Second)
    const response = await request

    expect(response.status).toBe(200)
    expect(calls).toBe(1)
    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
    expect(a.rec.errors[0].error).toBeInstanceOf(ErrCacheStoreTimeout)
    expect((a.rec.errors[0].error as ErrCacheStoreTimeout).code).toBe('ERR_CACHE_STORE_TIMEOUT')
  })

  it('gives back a lease the lock granted after the cache gave up on the attempt', async () => {
    const lock = new SharedLock()
    let arrive!: () => void
    lock.arrival = new Promise<void>(resolve => (arrive = resolve))
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      storeTimeout: 1 * Second,
    })
    fakeClock()

    const request = a.app.request('/data')
    await lock.attempts.reached(1)
    await vi.advanceTimersByTimeAsync(1 * Second)
    const response = await request

    expect(lock.releases.count).toBe(0)
    arrive()
    await turn()

    expect(response.status).toBe(200)
    expect(lock.releases.count).toBe(1)
    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
  })

  it('reports the release of a late lease that does not settle within storeTimeout', async () => {
    const lock = new SharedLock()
    lock.releaseFailure = { error: new Error('never'), sync: false }
    let arrive!: () => void
    lock.arrival = new Promise<void>(resolve => (arrive = resolve))
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      storeTimeout: 1 * Second,
    })
    fakeClock()

    const request = a.app.request('/data')
    await lock.attempts.reached(1)
    await vi.advanceTimersByTimeAsync(1 * Second)
    await request
    arrive()
    await lock.releases.reached(1)

    // The attempt given up on, and nothing yet of the release: it has its own storeTimeout to run.
    await vi.advanceTimersByTimeAsync(1 * Second - 1 * Millisecond)
    expect(a.rec.errors).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1 * Millisecond)
    await turn()

    expect(a.rec.errors).toHaveLength(2)
    expect(a.rec.errors[1].operation).toBe('lock')
    expect(a.rec.errors[1].error).toBeInstanceOf(ErrCacheStoreTimeout)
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

  it('never tries the lock for a request that staleWhileRevalidate lets be answered stale', async () => {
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

  it('makes the requests of a replica that waited wait on its own run once its wait ends', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    const entered = counter()
    let calls = 0
    const handler = async () => {
      calls++
      entered.tick()
      await g.hold()
      return { n: calls }
    }
    const a = await replica({ store, lock, handler, lockTimeout: 1 * Second })
    const b = await replica({ store, lock, handler, lockTimeout: 1 * Second })
    fakeClock()

    const aRequest = a.app.request('/data')
    await g.seen
    const bLeader = b.app.request('/data')
    await lock.refusals.reached(1)
    const bFollowers = [b.app.request('/data'), b.app.request('/data')]
    await store.reads.reached(6)
    await turn()

    await vi.advanceTimersByTimeAsync(1 * Second)
    await entered.reached(2)
    await turn()
    expect(calls).toBe(2)

    g.open()
    const responses = await Promise.all([aRequest, bLeader, ...bFollowers])

    expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200])
    expect(b.rec.hits.map(hit => hit.coalesced)).toEqual([true, true])
    expect(calls).toBe(2)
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
    const signals: AbortSignal[] = []
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler, signals, listen: true })
    fakeClock()

    const aRequest = a.app.request('/data')
    await g.seen
    const socket = await rawGet(b.port)
    await lock.refusals.reached(1)
    const follower = b.app.request('/data')
    await store.reads.reached(5)
    await turn()

    socket.destroy()
    await whenAborted(signals[0])
    await entered.reached(2)
    await turn()

    // A's run and the departed leader's; the follower waits on the latter, and no one contends in its place.
    expect(calls).toBe(2)
    expect(lock.attempts.count).toBe(2)

    g.open()
    const [aResponse, response] = await Promise.all([aRequest, follower])

    expect(aResponse.status).toBe(200)
    expect(response.headers.get('x-cache')).toBe('HIT')
    expect(b.rec.hits.map(hit => hit.coalesced)).toEqual([true])
    expect(calls).toBe(2)
  })

  it('serves a waiting replica the entry once it lands, while the lock is still taken', async () => {
    const lock = new SharedLock()
    lock.keepOnRelease = true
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
    fakeClock()

    const aRequest = a.app.request('/data')
    await g.seen
    const bRequest = b.app.request('/data')
    await lock.refusals.reached(1)
    await turn()

    g.open()
    await aRequest
    await vi.advanceTimersByTimeAsync(100 * Millisecond)
    const bResponse = await bRequest

    expect(bResponse.headers.get('x-cache')).toBe('HIT')
    expect(await bResponse.json()).toEqual({ n: 1 })
    expect(b.rec.hits.map(hit => hit.coalesced)).toEqual([true])
    expect(calls).toBe(1)
    expect(lock.attempts.count - lock.refusals.count).toBe(1)
  })

  it('serves a replica the entry the holder wrote between its miss and its first attempt', async () => {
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
    let arrive!: () => void
    lock.arrival = new Promise<void>(resolve => (arrive = resolve))
    const bRequest = b.app.request('/data')
    await lock.attempts.reached(2)

    g.open()
    await aRequest
    await lock.releases.reached(1)
    arrive()
    const bResponse = await bRequest

    expect(calls).toBe(1)
    expect(bResponse.headers.get('x-cache')).toBe('HIT')
    expect(await bResponse.json()).toEqual({ n: 1 })
    expect(b.rec.misses).toEqual([])
    expect(lock.releases.count).toBe(2)
  })

  it('makes no store call after the wait ended, when the lock refuses late', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    const entered = counter()
    let calls = 0
    const handler = async () => {
      calls++
      entered.tick()
      await g.hold()
      return { n: calls }
    }
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler, lockTimeout: 1 * Second, storeTimeout: 10 * Second })
    fakeClock()

    const aRequest = a.app.request('/data')
    await g.seen
    lock.deferRefusals = true
    const bRequest = b.app.request('/data')
    await lock.refusals.reached(1)
    await turn()
    const reads = store.reads.count

    await vi.advanceTimersByTimeAsync(1 * Second)
    lock.refuseNow()
    await entered.reached(2)

    expect(store.reads.count).toBe(reads)

    g.open()
    await Promise.all([aRequest, bRequest])
  })

  it('ends the wait at lockTimeout whatever the wall clock does', async () => {
    const lock = new SharedLock()
    const store = new LoggedStore([])
    const g = newGate()
    const entered = counter()
    let calls = 0
    const handler = async () => {
      calls++
      entered.tick()
      await g.hold()
      return { n: calls }
    }
    const a = await replica({ store, lock, handler })
    const b = await replica({ store, lock, handler, lockTimeout: 1 * Second })
    fakeClock()

    const aRequest = a.app.request('/data')
    await g.seen
    const bRequest = b.app.request('/data')
    await lock.refusals.reached(1)
    await turn()

    // A clock correction an hour back, while B waits.
    vi.setSystemTime(Date.now() - 1 * Hour)
    await vi.advanceTimersByTimeAsync(1 * Second)
    await turn()

    expect(calls).toBe(2)

    g.open()
    await Promise.all([aRequest, bRequest])
  })

  it('lets the requests behind a leader stuck in a lock call go on, when the cache has no storeTimeout', async () => {
    const lock = new SharedLock()
    lock.mode = 'hang'
    const rec = new Recorder()
    let calls = 0
    const router = new Router('')
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second } })
      .handler(() => ({ n: ++calls }))
    const store = new LoggedStore([])
    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
      .use(
        cachePlugin({
          store,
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
    fakeClock()

    const leader = app.request('/data')
    await lock.attempts.reached(1)
    const follower = app.request('/data')
    await store.reads.reached(2)
    await turn()

    // The wait ends at lockTimeout; the follower waits on the leader's run for lockTimeout more, then goes on.
    await vi.advanceTimersByTimeAsync(2 * Second)
    const response = await follower

    expect(response.status).toBe(200)
    expect(response.headers.get('x-cache')).toBe('MISS')
    expect(rec.misses.map(miss => miss.reason)).toEqual(['not-coalesced'])

    lock.refuseNow()
    expect((await leader).status).toBe(200)
  })

  // A handler timeout answers the request and its handler never runs, so no store hook is left to give the lease back.
  it('gives back a lease granted after a handler timeout answered, when the cache has no storeTimeout', async () => {
    const lock = new SharedLock()
    let arrive!: () => void
    lock.arrival = new Promise<void>(resolve => (arrive = resolve))
    const router = new Router('')
    router
      .get('/data')
      .config({ cache: { ttl: 60 * Second } })
      .handler(() => ({ ok: true }))
    const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
    app.server(() => ({ handlerTimeout: 1 * Second }))
    app
      .use(
        cachePlugin({
          store: new LoggedStore([]),
          etagGenerator: undefined,
          statusHeader: 'X-Cache',
          flights: new Map(),
          lockTimeout: 10 * Second,
          lock,
        }),
      )
      .mount(router)
    closers.push(() => app.close())
    await app.bootstrap()
    fakeClock()

    const request = app.request('/data')
    await lock.attempts.reached(1)
    await vi.advanceTimersByTimeAsync(1 * Second)
    const response = await request
    arrive()
    await turn()

    expect(response.status).toBe(503)
    expect(lock.releases.count).toBe(1)
  })

  it('reports a release that does not settle within storeTimeout', async () => {
    const lock = new SharedLock()
    lock.releaseFailure = { error: new Error('never'), sync: false }
    const a = await replica({
      store: new LoggedStore([]),
      lock,
      handler: () => ({ ok: true }),
      storeTimeout: 1 * Second,
    })
    fakeClock()

    const response = await a.app.request('/data')
    expect(response.status).toBe(200)
    await vi.advanceTimersByTimeAsync(1 * Second)
    await a.rec.failed.reached(1)

    expect(a.rec.errors).toHaveLength(1)
    expect(a.rec.errors[0].operation).toBe('lock')
    expect(a.rec.errors[0].error).toBeInstanceOf(ErrCacheStoreTimeout)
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

  it('contains a release that throws when the cache has no storeTimeout', async () => {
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
