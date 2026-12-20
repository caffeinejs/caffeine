import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { MAX_TIMER_DELAY, Millisecond, Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend, LockLease } from './backend.js'
import { FaultyBackend } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import { CaffeineDistLock, DistLock, type Lock } from './distlock.js'
import { ErrDistLockConfiguration, ErrLockFencingToken, ErrLockLost, ErrLockNotAcquired } from './errors.js'
import { RecordingLogger } from './log.testkit.js'
import type { ExtendContext, LostMessage } from './observability/channels.js'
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

/**
 * Holds every extension until the test opens the gate. It then answers as the memory backend does, or, when `grant`
 * is set, with a lease good for `ttl` from the moment the call was made, whatever the key's state.
 */
class GatedBackend implements DistLockBackend {
  /** Extensions sent. */
  extensions = 0
  grant = false
  open!: () => void

  readonly #opened = new Promise<void>(resolve => {
    this.open = resolve
  })
  readonly #inner = new MemoryLockBackend()

  tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    return this.#inner.tryAcquire(key, ttl)
  }

  async extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    this.extensions += 1
    // Read before the wait, as the shipped backends read it before they send.
    const sentAt = Date.now()
    await this.#opened

    return this.grant ? { ...lease, expiresAt: sentAt + ttl } : this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<void> {
    return this.#inner.release(lease)
  }
}

/** Answers the first `late` acquisitions with a lease that has already run out, as a backend that took too long does. */
class LateGrantBackend implements DistLockBackend {
  late = 0
  failRelease = false

  readonly #inner = new MemoryLockBackend()

  async tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    const lease = await this.#inner.tryAcquire(key, ttl)
    if (lease === undefined || this.late === 0) {
      return lease
    }

    this.late -= 1

    return { ...lease, expiresAt: Date.now() }
  }

  extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    return this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<void> {
    return this.failRelease ? Promise.reject(new Error('backend down')) : this.#inner.release(lease)
  }
}

const T = 60 * Millisecond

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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const lapsed = await lock.acquire('orders:rebuild', { ttl: 20 * Millisecond, renew: false })
    await vi.advanceTimersByTimeAsync(40)
    const successor = await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    await lapsed.release()

    expect(await lock.tryAcquire('orders:rebuild')).toBeUndefined()
    expect(successor.lost).toBe(false)
  })

  it('reports a lost lease from extend rather than pretending it was renewed', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const lapsed = await lock.acquire('orders:rebuild', { ttl: 20 * Millisecond, renew: false })
    await vi.advanceTimersByTimeAsync(40)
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

  it.each(['tryAcquire', 'acquire'] as const)(
    '%s renews by default, so the key outlives its original lease',
    async method => {
      const lock = await newLock()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

      const held = await lock[method]('orders:rebuild', { ttl: 60 * Millisecond })
      await vi.advanceTimersByTimeAsync(150)

      expect(await lock.tryAcquire('orders:rebuild')).toBeUndefined()
      expect(held!.lost).toBe(false)
    },
  )

  it('retries a renewal the backend failed, and keeps the lease when the next one lands', async () => {
    const backend = new FaultyBackend()
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    backend.failExtend = true
    const held = await lock.acquire('orders:rebuild', { ttl: 60 * Millisecond, renew: true })
    await vi.advanceTimersByTimeAsync(20)

    expect(held.lost).toBe(false)

    backend.failExtend = false
    await vi.advanceTimersByTimeAsync(80)

    expect(held.lost).toBe(false)
    expect(await lock.tryAcquire('orders:rebuild')).toBeUndefined()
  })

  it('withLock renews by default, so the action keeps the key past its original lease', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const taken = await lock.withLock(
      'k',
      async () => {
        await vi.advanceTimersByTimeAsync(150)

        return lock.tryAcquire('k')
      },
      { ttl: T },
    )

    expect(taken).toBeUndefined()
  })

  it.each(['tryAcquire', 'acquire'] as const)('%s lets the lease run out when renew is false', async method => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    await lock[method]('k', { ttl: T, renew: false })
    await vi.advanceTimersByTimeAsync(60)

    expect(await lock.tryAcquire('k')).toBeDefined()
  })

  it('aborts the signal with ErrLockLost when the lease runs out', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('k', { ttl: T, renew: false })
    await vi.advanceTimersByTimeAsync(59)

    expect(held.signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(held.signal.aborted).toBe(true)
    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect(held.signal.reason).toMatchObject({
      code: 'ERR_LOCK_LOST',
      reason: 'lapsed',
      key: 'k',
      fencingToken: held.fencingToken,
    })
  })

  // A key often carries an identifier from outside the application, and the message is what a log keeps.
  it('keeps a control character of the key out of the message of the loss', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('order:1\nforged line', { ttl: T, renew: false })
    await vi.advanceTimersByTimeAsync(60)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as ErrLockLost).message).not.toContain('order:1\nforged line')
    expect((held.signal.reason as ErrLockLost).key).toBe('order:1\nforged line')
  })

  it('aborts the signal with ErrLockLost when the backend refuses a renewal', async () => {
    const backend = new FaultyBackend()
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('k', { ttl: T })
    backend.stolen = true
    await vi.advanceTimersByTimeAsync(20)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as ErrLockLost).reason).toBe('taken')
  })

  it('aborts the signal with the platform abort error when the lock is released', async () => {
    const lock = await newLock()

    const held = await lock.acquire('k')

    expect(held.signal.aborted).toBe(false)

    await held.release()

    expect(held.signal.aborted).toBe(true)
    expect(held.signal.reason).not.toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as Error).name).toBe('AbortError')
  })

  it("keeps the loss as the signal's reason when a listener on the lost event releases the lock", async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('k', { ttl: T, renew: false })
    lock.events.on('lost', () => void held.release())
    await vi.advanceTimersByTimeAsync(60)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
  })

  it('loses the lease at its deadline when no renewal lands', async () => {
    const backend = new FaultyBackend()
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    backend.failExtend = true
    const held = await lock.acquire('k', { ttl: T })
    await vi.advanceTimersByTimeAsync(60)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
    expect(await lock.tryAcquire('k')).toBeDefined()
  })

  it('sends one renewal at a time, and tells the holder at the deadline when it never answers', async () => {
    const backend = new GatedBackend()
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const losses: LostMessage[] = []
    lock.events.on('lost', message => losses.push(message))

    try {
      const held = await lock.acquire('k', { ttl: T })
      await vi.advanceTimersByTimeAsync(59)

      expect(backend.extensions).toBe(1)
      expect(held.signal.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(1)

      expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
      expect(backend.extensions).toBe(1)

      // The renewal is refused only now, after the loss was announced: it adds no second one.
      backend.open()
      await vi.advanceTimersByTimeAsync(0)

      expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
      expect(losses.map(message => message.reason)).toEqual(['lapsed'])
    } finally {
      // A renewal left waiting would hold the close of the application.
      backend.open()
    }
  })

  it('waits at disposal for a renewal on the wire, even after its lease was announced lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const backend = new GatedBackend()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())

    await service.acquire('k', { ttl: T })
    await vi.advanceTimersByTimeAsync(60)

    let destroyed = false
    const destroying = service.onDestroy().then(() => {
      destroyed = true
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(destroyed).toBe(false)

    backend.open()
    await destroying

    expect(destroyed).toBe(true)
  })

  it('resolves false from an extend the backend answered after the loss was announced', async () => {
    const backend = new GatedBackend()
    backend.grant = true
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const extended: ExtendContext[] = []
    const losses: LostMessage[] = []
    lock.events.on('extend', ctx => extended.push(ctx))
    lock.events.on('lost', message => losses.push(message))

    const held = await lock.acquire('k', { ttl: T, renew: false })
    const extending = held.extend(1 * Minute)
    try {
      await vi.advanceTimersByTimeAsync(60)
    } finally {
      backend.open()
    }

    expect(await extending).toBe(false)
    expect(held.lost).toBe(true)
    expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
    expect(extended).toHaveLength(1)
    expect(extended[0]).toMatchObject({ renewal: false, outcome: 'extended' })
    expect(losses).toHaveLength(1)
  })

  it('keeps a lease the backend renewed, though the answer was read after the old deadline', async () => {
    const backend = new GatedBackend()
    backend.grant = true
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const start = Date.now()
    const held = await lock.acquire('k', { ttl: T })
    try {
      await vi.advanceTimersByTimeAsync(20)

      expect(backend.extensions).toBe(1)

      vi.setSystemTime(start + 70)
    } finally {
      backend.open()
    }
    await vi.advanceTimersByTimeAsync(0)

    expect(held.expiresAt).toBe(start + 80)
    expect(held.signal.aborted).toBe(false)
    expect(held.lost).toBe(false)
  })

  it('loses a lease whose renewal was answered after the deadline it set', async () => {
    const backend = new GatedBackend()
    backend.grant = true
    const lock = await newLock(backend)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const start = Date.now()
    const held = await lock.acquire('k', { ttl: T })
    try {
      await vi.advanceTimersByTimeAsync(20)

      expect(backend.extensions).toBe(1)

      vi.setSystemTime(start + 90)
    } finally {
      backend.open()
    }
    await vi.advanceTimersByTimeAsync(1)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
  })

  it('watches the deadline an explicit extend moved later', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('k', { ttl: T, renew: false })
    await held.extend(200 * Millisecond)
    await vi.advanceTimersByTimeAsync(60)

    expect(held.signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(140)

    expect(held.signal.aborted).toBe(true)
  })

  it('watches the deadline an explicit extend moved sooner', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('k', { ttl: 1 * Minute, renew: false })
    await held.extend(50 * Millisecond)
    await vi.advanceTimersByTimeAsync(49)

    expect(held.signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)

    expect(held.signal.aborted).toBe(true)
  })

  it('does not call a lease longer than a timer can wait lost before its deadline', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('k', { ttl: 2 * MAX_TIMER_DELAY, renew: false })
    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY)

    expect(held.signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY)

    expect(held.signal.aborted).toBe(true)
  })

  // A key granted after its lease ran out may already be another holder's: starting the work on it is the failure a
  // lock exists to prevent.
  it('refuses a key the backend granted after its lease ran out, and hands it back', async () => {
    const backend = new LateGrantBackend()
    const lock = await newLock(backend)
    backend.late = 1

    expect(await lock.tryAcquire('k', { ttl: 1 * Minute })).toBeUndefined()
    expect(await lock.tryAcquire('k', { ttl: 1 * Minute })).toBeDefined()
  })

  it('tries again inside the wait budget after a key granted too late', async () => {
    const backend = new LateGrantBackend()
    const lock = await newLock(backend)
    backend.late = 1

    const held = await lock.acquire('k', { ttl: 1 * Minute, wait: 2 * Second, retryDelay: 5 * Millisecond })

    expect(held.lost).toBe(false)
    expect(held.signal.aborted).toBe(false)
  })

  it('reports a key granted too late as held even when it cannot be handed back', async () => {
    const backend = new LateGrantBackend()
    const log = new RecordingLogger()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, log)
    backend.late = 1
    backend.failRelease = true

    expect(await service.tryAcquire('k', { ttl: 1 * Minute })).toBeUndefined()
    expect(log.at('warn').map(r => r.fields.operation)).toEqual(['acquire', 'release'])
  })

  it.each(['acquire', 'once'] as const)(
    'does not renew a lock %s took after the service was disposed',
    async method => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const service = new CaffeineDistLock(new MemoryLockBackend(), DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
      await service.onDestroy()

      const reason =
        method === 'acquire'
          ? await service.acquire('k', { ttl: T }).then(async held => {
              await vi.advanceTimersByTimeAsync(60)

              return held.signal.reason as unknown
            })
          : await service
              .once(
                'k',
                async held => {
                  await vi.advanceTimersByTimeAsync(60)

                  return held.signal.reason as unknown
                },
                { ttl: T, renew: true },
              )
              .then(ran => ran.result)

      expect(reason).toBeInstanceOf(ErrLockLost)
      expect((reason as ErrLockLost).reason).toBe('lapsed')
    },
  )

  it('still tells a holder its lease ran out after the service was disposed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const service = new CaffeineDistLock(new MemoryLockBackend(), DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())

    const held = await service.acquire('k', { ttl: 300 * Millisecond })
    await service.onDestroy()
    await vi.advanceTimersByTimeAsync(300)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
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

    const extendedUntil = held.expiresAt

    // The next renewal comes a third of the three seconds the extend asked for later, and not before.
    await vi.advanceTimersByTimeAsync(999)

    expect(held.expiresAt).toBe(extendedUntil)

    await vi.advanceTimersByTimeAsync(1)

    expect(held.expiresAt).toBe(extendedUntil + 1_000)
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

describe('once action', () => {
  it('receives the lock it runs under', async () => {
    const lock = await newLock()

    await expect(lock.once('job', held => [held.key, held.fencingToken, held.signal.aborted])).resolves.toEqual({
      executed: true,
      result: ['job', 1, false],
    })
  })

  it('has its signal aborted with ErrLockLost when the window closes under it', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const ran = await lock.once(
      'job',
      async held => {
        await vi.advanceTimersByTimeAsync(40)

        return held.signal.reason
      },
      { ttl: 20 * Millisecond },
    )

    expect(ran.result).toBeInstanceOf(ErrLockLost)
    expect((ran.result as ErrLockLost).reason).toBe('lapsed')
  })

  it('loses its hold when it ends, and the window stands', async () => {
    const lock = await newLock()

    const ran = await lock.once('job', held => held, { ttl: 1 * Minute })

    expect(ran.executed).toBe(true)
    const leaked = ran.result!

    expect(leaked.signal.aborted).toBe(true)
    expect((leaked.signal.reason as Error).name).toBe('AbortError')
    expect(await leaked.extend()).toBe(false)

    await leaked.release()

    expect(await lock.once('job', () => 'again', { ttl: 1 * Minute })).toEqual({ executed: false })
  })

  it('loses its hold when it throws and the window is kept', async () => {
    const lock = await newLock()
    const boom = new Error('boom')
    let leaked: Lock | undefined

    await expect(
      lock.once(
        'job',
        held => {
          leaked = held
          throw boom
        },
        { ttl: 1 * Minute, releaseOnError: false },
      ),
    ).rejects.toBe(boom)

    expect(leaked!.signal.aborted).toBe(true)
    expect((leaked!.signal.reason as Error).name).toBe('AbortError')
    expect(await leaked!.extend()).toBe(false)

    await leaked!.release()

    expect(await lock.once('job', () => 'again', { ttl: 1 * Minute })).toEqual({ executed: false })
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
