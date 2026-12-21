import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { Millisecond, Minute, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend, LockLease } from './backend.js'
import { StalledBackend } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { DistLockBuilder } from './builder.js'
import { DistLock } from './distlock.js'
import { DistributedLock } from './plugin.js'

/**
 * Counts renewals, so a timer that outlived the application it belongs to is visible.
 *
 * `extend` takes real time on purpose: a renewal that is already on the wire is the case shutdown has to
 * handle, and a backend answering synchronously never produces one.
 */
class CountingBackend implements DistLockBackend {
  /** Renewals sent. */
  extensions = 0

  /** Renewals answered. Below {@link extensions} exactly while one is on the wire. */
  settled = 0

  readonly #inner = new MemoryLockBackend()

  tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    return this.#inner.tryAcquire(key, ttl)
  }

  async extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    this.extensions += 1
    await sleep(50)

    const next = await this.#inner.extend(lease, ttl)
    this.settled += 1

    return next
  }

  release(lease: LockLease): Promise<void> {
    return this.#inner.release(lease)
  }
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close().catch(() => undefined)
  }
})

async function newApp(
  backend: DistLockBackend,
  configure: (d: DistLockBuilder) => void = () => undefined,
): Promise<{ lock: DistLock; close: () => Promise<void> }> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    DistributedLock(d => {
      d.backend(backend)
      configure(d)
    }),
  )

  await app.bootstrap()
  opened.push(() => app.close())

  return { lock: app.container.get(DistLock), close: () => app.close() }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('distlock lifecycle', () => {
  // A renewal timer that keeps firing after the container is disposed is a leak that also keeps writing to a
  // backend the application no longer owns. The close lands while a renewal is in flight, which is the case
  // clearing the pending timer cannot reach: that renewal has already left, and it is the one that would
  // arm the next timer.
  it('stops renewing once the application is closed', async () => {
    const backend = new CountingBackend()
    const { lock, close } = await newApp(backend)

    // Renews at a third of the lease, so the first renewal leaves at ~100ms and answers 50ms later.
    await lock.acquire('orders:rebuild', { ttl: 300, renew: true })
    await sleep(110)

    // Precondition: one renewal is on the wire, unanswered. Without it this test proves nothing.
    expect(backend.extensions).toBe(1)
    expect(backend.settled).toBe(0)

    await close()

    // Disposal waited for it, so the application no longer has a write outstanding.
    expect(backend.settled).toBe(1)

    const renewed = backend.extensions
    await sleep(400)

    expect(backend.extensions).toBe(renewed)
  })

  it('disposes while a renewal never answers, once the backend timeout passes (ISS-96)', async () => {
    const T = 60 * Millisecond
    const backend = new StalledBackend()
    backend.stalled.add('extend')
    const { lock, close } = await newApp(backend, d => d.backendTimeout(T))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const start = Date.now()

    try {
      await lock.acquire('k', { ttl: 300 * Millisecond })
      const reached = backend.nextCall('extend')
      await vi.advanceTimersByTimeAsync(100)
      await reached

      let closed = false
      void close().then(() => {
        closed = true
      })
      await vi.advanceTimersByTimeAsync(start + 100 + T - 1 - Date.now())

      expect(closed).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(0)

      expect(closed).toBe(true)
    } finally {
      backend.answer('extend')
    }
  })

  // Without the release, every deploy leaves the key taken for the rest of the lease with nobody holding it.
  it('frees a held key when the application closes, so another replica takes it at once', async () => {
    const backend = new MemoryLockBackend()
    const closing = await newApp(backend)
    const other = await newApp(backend)

    await closing.lock.acquire('orders:rebuild', { ttl: 1 * Minute })
    expect(await other.lock.tryAcquire('orders:rebuild')).toBeUndefined()

    await closing.close()

    expect(await other.lock.tryAcquire('orders:rebuild')).toBeDefined()
  })

  // Shutdown must not hand the window back: the whole point is that the next replica to come up, or the next
  // tick of the same schedule, still finds the work already claimed.
  it('leaves a once window standing after the application is closed', async () => {
    const backend = new MemoryLockBackend()
    const { lock, close } = await newApp(backend)

    await lock.once('nightly-report', () => 'done', { ttl: 1 * Minute })
    await close()

    expect(await backend.tryAcquire('nightly-report', 1_000)).toBeUndefined()
  })
})
