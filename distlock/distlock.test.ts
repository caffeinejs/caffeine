import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { MAX_TIMER_DELAY, Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend, LockLease } from './backend.js'
import { FaultyBackend } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import { CaffeineDistLock, DistLock } from './distlock.js'
import { ErrDistLockConfiguration, ErrLockFencingToken, ErrLockNotAcquired } from './errors.js'
import { RecordingLogger } from './log.testkit.js'
import { DEFAULT_DIST_LOCK_OPTIONS } from './options.js'
import { DistributedLock } from './plugin.js'

/** Records what reached the backend, so the caller's signal can be followed all the way down. */
class RecordingBackend implements DistLockBackend {
  readonly signals: Array<AbortSignal | undefined> = []

  readonly #inner = new MemoryLockBackend()

  tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease | undefined> {
    this.signals.push(signal)

    return this.#inner.tryAcquire(key, ttl)
  }

  extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    return this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<void> {
    return this.#inner.release(lease)
  }
}

let close: (() => Promise<unknown>) | undefined

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await close?.()
  close = undefined
})

async function newLock(backend: DistLockBackend = new MemoryLockBackend()): Promise<DistLock> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    DistributedLock(d => d.backend(backend)),
  )

  await app.bootstrap()
  close = () => app.close()

  return app.container.get(DistLock)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('distributed lock', () => {
  // The claim the whole package makes: while one holder has the key, nobody else gets it.
  it('refuses a second holder while the key is taken', async () => {
    const lock = await newLock()

    const held = await lock.tryAcquire('orders:rebuild')

    expect(held).toBeDefined()
    expect(await lock.tryAcquire('orders:rebuild')).toBeUndefined()
  })

  it('retries until the holder gives the key back, inside the wait budget', async () => {
    const lock = await newLock()
    const held = await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    setTimeout(() => void held.release(), 30)

    const second = await lock.acquire('orders:rebuild', { wait: 2 * Second, retryDelay: 5 })

    expect(second.key).toBe('orders:rebuild')
    expect(second.holderID).not.toBe(held.holderID)
  })

  it('hands the holder the fencing token the backend granted', async () => {
    const backend = new FaultyBackend()
    const lock = await newLock(backend)
    backend.forgedFencingToken = 731

    const held = await lock.tryAcquire('k')

    expect(held!.fencingToken).toBe(731)
  })

  it('gives each holder of a key a greater fencing token than the last', async () => {
    const lock = await newLock()

    const first = await lock.acquire('orders:rebuild')
    await first.release()
    const second = await lock.acquire('orders:rebuild')

    expect(second.fencingToken).toBeGreaterThan(first.fencingToken)
  })

  it.each([0, -1, 1.5, Number.NaN, 2 ** 53, '7'])(
    'refuses a key granted with the fencing token %s, and hands the key back',
    async forged => {
      const backend = new FaultyBackend()
      const lock = await newLock(backend)
      backend.forgedFencingToken = forged

      const error = await lock.tryAcquire('k').catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ErrLockFencingToken)
      expect((error as ErrLockFencingToken).code).toBe('ERR_LOCK_FENCING_TOKEN')
      expect((error as ErrLockFencingToken).cause).toBeUndefined()

      backend.forgedFencingToken = undefined

      expect(await lock.tryAcquire('k')).toBeDefined()
    },
  )

  it('logs a failed hand-back of a refused key and keeps its error as the cause of the refusal', async () => {
    const backend = new FaultyBackend()
    const log = new RecordingLogger()
    const lock = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, log)
    backend.forgedFencingToken = 0
    backend.failRelease = true

    const error = await lock.tryAcquire('k').catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrLockFencingToken)
    const warnings = log.at('warn')
    expect(warnings.map(r => r.fields.operation)).toEqual(['release', 'acquire'])
    expect((error as ErrLockFencingToken).cause).toBeInstanceOf(Error)
    expect((error as ErrLockFencingToken).cause).toBe(warnings[0]!.fields.err)
    expect(warnings[1]!.fields.err).toBe(error)
  })

  // Giving up has to be loud and has to say which key, or a caller cannot tell one stuck lock from another.
  it('throws ErrLockNotAcquired naming the key once the wait budget is spent', async () => {
    const lock = await newLock()
    await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    const error = await lock.acquire('orders:rebuild', { wait: 50, retryDelay: 5 }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrLockNotAcquired)
    expect((error as ErrLockNotAcquired).code).toBe('ERR_LOCK_NOT_ACQUIRED')
    expect((error as Error).message).toContain('"orders:rebuild"')
  })

  // A timer longer than the range fires after 1 ms, so such a delay would turn every pause into a spin.
  it('refuses a per-call retryDelay longer than a timer can wait', async () => {
    const lock = await newLock()
    await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    const error = await lock
      .acquire('orders:rebuild', { wait: 50, retryDelay: MAX_TIMER_DELAY + 1 })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ErrDistLockConfiguration)
    expect((error as Error).message).toContain('Cannot acquire lock "orders:rebuild": retry delay')
  })

  it('accepts a per-call retryDelay of exactly what a timer can wait', async () => {
    const lock = await newLock()

    const held = await lock.acquire('orders:rebuild', { retryDelay: MAX_TIMER_DELAY })

    expect(held.key).toBe('orders:rebuild')
  })

  // Jitter adds up to a whole retryDelay on top of it. Past the timer range the pause fires after 1 ms, so a
  // key held for hours would be polled in a spin.
  it('keeps a jittered pause inside the range a timer can wait', async () => {
    const backend = new RecordingBackend()
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
      DistributedLock(d => d.backend(backend).retryJitter(1)),
    )

    await app.bootstrap()
    close = () => app.close()
    const lock = app.container.get(DistLock)
    // The holder's lease outlasts the whole test, so every attempt finds the key taken.
    await lock.acquire('orders:rebuild', { ttl: 4 * MAX_TIMER_DELAY })
    backend.signals.length = 0

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    // Half a delay of jitter on top of a delay at the bound always crosses it.
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const controller = new AbortController()
    const waiting = lock.acquire('orders:rebuild', {
      wait: 3 * MAX_TIMER_DELAY,
      retryDelay: MAX_TIMER_DELAY,
      signal: controller.signal,
    })
    const reason = new Error('test over')

    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY - 1)

    expect(backend.signals).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)

    expect(backend.signals).toHaveLength(2)

    controller.abort(reason)
    await expect(waiting).rejects.toBe(reason)
  })

  it('makes a single attempt when the wait budget is zero', async () => {
    const lock = await newLock()
    await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    await expect(lock.acquire('orders:rebuild', { wait: 0 })).rejects.toBeInstanceOf(ErrLockNotAcquired)
  })

  // The correctness rule a distributed lock lives or dies on: a holder whose lease already lapsed must not be
  // able to unlock the replica that took the key over. An unconditional delete fails right here.
  it('does not let a lapsed holder release the key its successor now holds', async () => {
    const lock = await newLock()

    const lapsed = await lock.acquire('orders:rebuild', { ttl: 20 })
    await sleep(40)
    const successor = await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    await lapsed.release()

    expect(await lock.tryAcquire('orders:rebuild')).toBeUndefined()
    expect(successor.lost).toBe(false)
  })

  it('reports a lost lease from extend rather than pretending it was renewed', async () => {
    const lock = await newLock()

    const lapsed = await lock.acquire('orders:rebuild', { ttl: 20 })
    await sleep(40)
    await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    expect(await lapsed.extend(1 * Minute)).toBe(false)
    expect(lapsed.lost).toBe(true)
  })

  it('releases the key when the action throws, and lets the original error through', async () => {
    const lock = await newLock()
    const boom = new Error('boom')

    await expect(lock.withLock('orders:rebuild', () => Promise.reject(boom))).rejects.toBe(boom)

    expect(await lock.tryAcquire('orders:rebuild')).toBeDefined()
  })

  it('releases the key when the action returns', async () => {
    const lock = await newLock()

    await expect(lock.withLock('orders:rebuild', () => 'done')).resolves.toBe('done')

    expect(await lock.tryAcquire('orders:rebuild')).toBeDefined()
  })

  it('releases at the end of an `await using` block', async () => {
    const lock = await newLock()

    {
      await using held = await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

      expect(held.lost).toBe(false)
      expect(await lock.tryAcquire('orders:rebuild')).toBeUndefined()
    }

    expect(await lock.tryAcquire('orders:rebuild')).toBeDefined()
  })

  // Renewal is the only thing standing between a long critical section and a lease that lapses under it.
  it('keeps the key past its original lease while renewal is on', async () => {
    const lock = await newLock()
    // Renewals and the backend's expiry run on the fake clock, so a busy machine cannot make one late.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    await lock.acquire('orders:rebuild', { ttl: 60, renew: true })
    await vi.advanceTimersByTimeAsync(150)

    expect(await lock.tryAcquire('orders:rebuild')).toBeUndefined()
  })

  // A third of a lease past the timer range would fire after 1 ms, renewing a lease that has hours to run.
  it('does not renew early a lease whose third is longer than a timer can wait', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('orders:rebuild', { ttl: 4 * MAX_TIMER_DELAY, renew: true })
    const expiresAt = held.expiresAt

    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY - 1)

    expect(held.expiresAt).toBe(expiresAt)

    await vi.advanceTimersByTimeAsync(1)

    // A renewal re-grants the lease from the moment it runs, which moves its expiry.
    expect(held.expiresAt).toBe(expiresAt + MAX_TIMER_DELAY)
  })

  // An explicit extend is a decision about this lock, not about this one tick of it: renewal must carry the
  // new duration rather than reverting to whatever `acquire` was called with.
  it('renews on the duration an explicit extend asked for', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('orders:rebuild', { ttl: 1_000, renew: true })
    expect(await held.extend(3_000)).toBe(true)

    // Past the first renewal, which was armed for a third of the original second.
    await vi.advanceTimersByTimeAsync(400)

    expect(held.expiresAt - Date.now()).toBeGreaterThan(2_000)
  })

  it('hands the caller signal to the backend', async () => {
    const backend = new RecordingBackend()
    const lock = await newLock(backend)
    const controller = new AbortController()

    await lock.tryAcquire('orders:rebuild', { signal: controller.signal })

    // Identity, not equality: two distinct unaborted signals compare equal structurally.
    expect(backend.signals).toHaveLength(1)
    expect(backend.signals[0]).toBe(controller.signal)
  })

  it('stops waiting when the caller aborts', async () => {
    const lock = await newLock()
    await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    const controller = new AbortController()
    const waiting = lock.acquire('orders:rebuild', { wait: 10 * Second, retryDelay: 5, signal: controller.signal })
    const reason = new Error('caller went away')

    setTimeout(() => controller.abort(reason), 20)

    await expect(waiting).rejects.toBe(reason)
  })
})

describe('DistLock', () => {
  // A package that loads its own copy of this one still injects the binding the application made.
  it('is one token across loaded copies of the package', async () => {
    vi.resetModules()
    const copy = await import('./distlock.js')

    expect(copy.CaffeineDistLock).not.toBe(CaffeineDistLock)
    expect(copy.DistLock).toBe(DistLock)
  })
})
