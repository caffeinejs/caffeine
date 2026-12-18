import { HTTPCaching, HTTPCachingOptionsBuilder, type HTTPCacheLock } from '@caffeinejs/caching/http'
import { MemoryHTTPCacheStore } from '@caffeinejs/caching/store/memory'
import { CaffeineIoC, token } from '@caffeinejs/di'
import { DistLock, DistributedLock } from '@caffeinejs/distlock'
import { MemoryLockBackend } from '@caffeinejs/distlock/backend/memory'
import { Router, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * `HTTPCaching` given the `DistLock` of `@caffeinejs/distlock` as its lock: the lock fits as it is, and two
 * replicas sharing one lock server run the handler once for a miss they both see. A change to `DistLock` that
 * breaks the fit breaks this file.
 */

// Checked by the compiler only: it is never called.
function fits(distLock: DistLock): void {
  const lock: HTTPCacheLock = distLock
  new HTTPCachingOptionsBuilder().lock(DistLock)
  new HTTPCachingOptionsBuilder().lock(distLock)
  // @ts-expect-error a token that resolves to something that is not a lock
  new HTTPCachingOptionsBuilder().lock(token<{ name: string }>(Symbol('x')))
  HTTPCaching({ lock: distLock })
  HTTPCaching({ lock: DistLock })
  // @ts-expect-error a token that resolves to something that is not a lock
  HTTPCaching({ lock: token<{ name: string }>(Symbol('x')) })
  void lock
}
void fits

function gate() {
  let open!: () => void
  let entered!: () => void
  const opened = new Promise<void>(resolve => (open = resolve))
  const seen = new Promise<void>(resolve => (entered = resolve))

  return {
    open,
    /** Resolves once the handler has been entered. */
    seen,
    async hold() {
      entered()
      await opened
    },
  }
}

function counter() {
  let count = 0
  const waiting: { n: number; resolve: () => void }[] = []

  return {
    get count() {
      return count
    },
    tick() {
      count++
      for (const waiter of waiting.splice(0)) {
        if (count >= waiter.n) {
          waiter.resolve()
        } else {
          waiting.push(waiter)
        }
      }
    },
    reached(n: number): Promise<void> {
      return count >= n ? Promise.resolve() : new Promise(resolve => waiting.push({ n, resolve }))
    },
  }
}

describe('HTTPCaching with the DistLock of @caffeinejs/distlock', () => {
  const closers: (() => Promise<unknown>)[] = []

  afterEach(async () => {
    await Promise.all(closers.splice(0).map(close => close()))
  })

  it('serves two replicas sharing one lock server from one handler run', async () => {
    const backend = new MemoryLockBackend()
    const store = new MemoryHTTPCacheStore()
    const g = gate()
    let calls = 0

    async function replica() {
      const router = new Router('')
      router
        .get('/data')
        .config({ cache: { ttl: 60 * Second } })
        .handler(async () => {
          calls++
          await g.hold()
          return { n: calls }
        })
      const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
        .install(DistributedLock(d => d.backend(backend)))
        .use(HTTPCaching(b => b.store(store).lock(DistLock)))
        .mount(router)
      closers.push(() => app.close())
      await app.bootstrap()
      return app
    }

    const a = await replica()
    const b = await replica()
    closers.push(async () => g.open())

    const contended = counter()
    const onContended = () => contended.tick()
    const events = b.container.get(DistLock).events
    events.on('contended', onContended)
    try {
      const first = a.request('/data')
      await g.seen
      const second = b.request('/data')
      await contended.reached(1)
      g.open()
      const [fromA, fromB] = await Promise.all([first, second])

      expect(calls).toBe(1)
      expect(await fromA.json()).toEqual({ n: 1 })
      expect(await fromB.json()).toEqual({ n: 1 })
    } finally {
      events.off('contended', onContended)
    }
  })
})
