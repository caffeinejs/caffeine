import { AsyncLocalStorage } from 'node:async_hooks'

import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC } from '@caffeinejs/di'
import { MAX_TIMER_DELAY, Millisecond, Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DistLockBackend, LockLease } from './backend.js'
import { FaultyBackend, StalledBackend, track } from './backend.testkit.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import { CaffeineDistLock, DistLock, IDistLock, type AcquireOptions, type Lock } from './distlock.js'
import {
  ErrDistLockConfiguration,
  ErrLockBackendTimeout,
  ErrLockFencingToken,
  ErrLockLost,
  ErrLockNotAcquired,
  type LockBackendOperation,
} from './errors.js'
import { RecordingLogger } from './log.testkit.js'
import type { ExtendContext, LostMessage } from './observability/channels.js'
import { DEFAULT_DIST_LOCK_OPTIONS, type DistLockOptions } from './options.js'
import { DistributedLock } from './plugin.js'
import { ManualClock } from './testing/index.js'

/** Records what reached the backend, so the caller's signal can be followed all the way down. */
class RecordingBackend implements DistLockBackend {
  readonly signals: Array<AbortSignal | undefined> = []

  readonly #inner = new MemoryLockBackend()

  tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease | undefined> {
    this.signals.push(signal)

    return this.#inner.tryAcquire(key, ttl)
  }

  extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    return this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<boolean> {
    return this.#inner.release(lease)
  }
}

/**
 * Holds every extension until the test answers it alone or opens the gate for all. Behind the open gate it answers as
 * the memory backend does, or, when `grant` is set, with a deadline `ttl` after the moment the call was made, whatever
 * the key's state.
 */
class GatedBackend implements DistLockBackend {
  /** Extensions sent. */
  extensions = 0
  grant = false
  open!: () => void

  readonly #opened = new Promise<void>(resolve => {
    this.open = resolve
  })
  readonly #answers: Array<(granted: boolean) => void> = []
  readonly #inner = new MemoryLockBackend()

  /**
   * Answers the extension sent `nth`, from 1, and no other: with a deadline `ttl` after the moment the call was made, or
   * as refused.
   */
  answer(nth: number, granted: boolean): void {
    this.#answers[nth - 1](granted)
  }

  tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    return this.#inner.tryAcquire(key, ttl)
  }

  extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    this.extensions += 1
    // Read before the wait, as the shipped backends read it before they send.
    const deadline = Date.now() + ttl

    return Promise.race([
      new Promise<number | undefined>(resolve => {
        this.#answers.push(granted => resolve(granted ? deadline : undefined))
      }),
      this.#opened.then(() => (this.grant ? deadline : this.#inner.extend(lease, ttl))),
    ])
  }

  release(lease: LockLease): Promise<boolean> {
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

  extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    return this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<boolean> {
    return this.failRelease ? Promise.reject(new Error('backend down')) : this.#inner.release(lease)
  }
}

/** Hands out each lease as an object of a class with getters: the contract asks for readable properties, not own ones. */
class GetterLeaseBackend implements DistLockBackend {
  readonly #inner = new MemoryLockBackend()

  async tryAcquire(key: string, ttl: Duration): Promise<LockLease | undefined> {
    const lease = await this.#inner.tryAcquire(key, ttl)

    return lease === undefined ? undefined : new GetterLease(lease)
  }

  extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    return this.#inner.extend(lease, ttl)
  }

  release(lease: LockLease): Promise<boolean> {
    return this.#inner.release(lease)
  }
}

class GetterLease implements LockLease {
  readonly #lease: LockLease

  constructor(lease: LockLease) {
    this.#lease = lease
  }

  get key(): string {
    return this.#lease.key
  }

  get holderID(): string {
    return this.#lease.holderID
  }

  get fencingToken(): number {
    return this.#lease.fencingToken
  }

  get expiresAt(): number {
    return this.#lease.expiresAt
  }
}

/** Records the delay of each timer that asks to keep the process alive, and which of them are still waiting. */
class RefClock extends ManualClock {
  readonly refs: Duration[] = []
  readonly waiting = new Set<unknown>()

  override setTimeout(callback: () => void, delay: Duration, options?: { ref?: boolean }): number {
    const id = super.setTimeout(() => {
      this.waiting.delete(id)
      callback()
    }, delay)
    if (options?.ref === true) {
      this.refs.push(delay)
      this.waiting.add(id)
    }

    return id
  }

  override clearTimeout(handle: unknown): void {
    this.waiting.delete(handle)
    super.clearTimeout(handle)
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

/** Fakes the clock. `to(ms)` drives it to `ms` after `start`, then lets the promises that woke up run. */
function fakeClock(): { start: number; to: (ms: number) => Promise<void> } {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const start = Date.now()

  const to = async (ms: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(Math.max(0, start + ms - Date.now()))
    await vi.advanceTimersByTimeAsync(0)
  }

  return { start, to }
}

/** A lock service over a {@link StalledBackend} holding `stalled`, on a {@link fakeClock}. */
function stalledService(stalled: LockBackendOperation[], backendTimeout: Duration = T) {
  const { to } = fakeClock()
  const backend = new StalledBackend()
  for (const operation of stalled) {
    backend.stalled.add(operation)
  }
  const log = new RecordingLogger()
  const service = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, backendTimeout }, log)
  answered.push(backend)

  return { backend, service, log, to }
}

/** A lock service over a {@link GatedBackend}, on a {@link fakeClock}. */
function gatedService(backendTimeout: Duration = T) {
  const { start, to } = fakeClock()
  const backend = new GatedBackend()
  const log = new RecordingLogger()
  const service = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, backendTimeout }, log)

  return { backend, service, log, start, to }
}

/**
 * A {@link stalledService} with no jitter and disposed after the test, recording when each attempt found the key held,
 * in milliseconds after the service was made.
 */
function waitingService() {
  const made = stalledService([])
  const start = Date.now()
  close = () => made.service.onDestroy()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const attempts: number[] = []
  made.service.events.on('contended', () => attempts.push(Date.now() - start))

  return { ...made, attempts }
}

// Every stalled backend a test made, answered once it ends so no call is left hanging.
const answered: StalledBackend[] = []

afterEach(() => {
  for (const backend of answered.splice(0)) {
    for (const operation of ['acquire', 'extend', 'release'] as const) {
      backend.stalled.delete(operation)
      backend.answer(operation)
    }
  }
})

async function newLock(backend: DistLockBackend = new MemoryLockBackend()): Promise<DistLock> {
  const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install(
    DistributedLock(d => d.backend(backend)),
  )

  await app.bootstrap()
  close = () => app.close()

  return app.container.get(DistLock)
}

/** Each way to ask for a lock, given an empty key. */
const emptyKeyCalls = [
  { method: 'tryAcquire', call: (lock: DistLock) => lock.tryAcquire('') },
  { method: 'acquire', call: (lock: DistLock) => lock.acquire('') },
  { method: 'withLock', call: (lock: DistLock) => lock.withLock('', () => undefined) },
  { method: 'once', call: (lock: DistLock) => lock.once('', () => undefined) },
]

type WaitingMethod = 'acquire' | 'withLock'

const WAITING: readonly WaitingMethod[] = ['acquire', 'withLock']

/** Each duration a call cannot run on, in each way to ask for a lock that uses it. */
const refusedDurations = [
  { option: 'ttl', values: [0, -1 * Second, Number.NaN, Infinity], methods: ['tryAcquire', ...WAITING] as const },
  { option: 'wait', values: [-1 * Second, Number.NaN, Infinity], methods: WAITING },
  { option: 'retryDelay', values: [-1 * Second, Number.NaN, Infinity], methods: WAITING },
].flatMap(({ option, values, methods }) => values.flatMap(value => methods.map(method => ({ option, value, method }))))

/** Asks for the key `k`. */
function ask(
  lock: DistLock,
  method: 'tryAcquire' | WaitingMethod,
  options?: AcquireOptions,
): Promise<Lock | undefined> {
  return method === 'withLock' ? lock.withLock('k', () => undefined, options) : lock[method]('k', options)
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
    expect((error as ErrLockNotAcquired).reason).toBe('taken')
    expect((error as ErrLockNotAcquired).key).toBe('orders:rebuild')
    expect((error as ErrLockNotAcquired).wait).toBe(50)
  })

  // The text is the only place the unit shows.
  it('prints the wait budget of a timeout as a duration, not as raw milliseconds', async () => {
    const { backend, service, to } = stalledService([])
    await backend.tryAcquire('k', 1 * Minute)

    const waiting = track(service.acquire('k', { wait: 1500 * Millisecond }))
    await to(1500)

    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
    expect((waiting.error as Error).message).toContain('1.5s')
    expect((waiting.error as Error).message).not.toContain('1500')
  })

  it.each(emptyKeyCalls)('refuses an empty key in $method before it reaches the backend', async ({ call }) => {
    const { backend, service } = stalledService([])

    await expect(call(service)).rejects.toBeInstanceOf(ErrDistLockConfiguration)

    expect(backend.sent.acquire).toBe(0)
  })

  it.each(['withLock', 'once'] as const)('does not run the action of %s given an empty key', async method => {
    const { service } = stalledService([])
    let ran = false

    await service[method]('', () => {
      ran = true
    }).catch(() => undefined)

    expect(ran).toBe(false)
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

  // Accepted, each fails without a word: a key that is never held or never given up, or a store asked in a loop.
  it.each(refusedDurations)(
    'refuses a $option of $value in $method before an acquisition starts',
    async ({ option, value, method }) => {
      const { backend, service, to } = stalledService([])
      close = () => service.onDestroy()
      const onAcquire = vi.fn()
      service.events.on('acquire', onAcquire)

      const asked = track(ask(service, method, { [option]: value }))
      await to(0)

      expect(asked.error).toBeInstanceOf(ErrDistLockConfiguration)
      expect(backend.sent.acquire).toBe(0)
      expect(onAcquire).not.toHaveBeenCalled()
    },
  )

  it.each(refusedDurations)(
    'refuses a configured $option of $value in $method when the service is built without the builder',
    async ({ option, value, method }) => {
      const { backend, log, to } = stalledService([])
      const service = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, [option]: value }, log)
      close = () => service.onDestroy()

      const asked = track(ask(service, method))
      await to(0)

      expect(asked.error).toBeInstanceOf(ErrDistLockConfiguration)
      expect(backend.sent.acquire).toBe(0)
    },
  )

  // The text is the only place that says which duration it was, and what it held.
  it.each([
    { option: 'ttl', value: 0, written: '0ms' },
    { option: 'ttl', value: Infinity, written: 'Infinity' },
    { option: 'wait', value: Number.NaN, written: 'NaN' },
    // Rounded to the nanosecond it would read as 0, which a wait may be.
    { option: 'wait', value: -1e-7 * Millisecond, written: '-1e-7ms' },
    { option: 'retryDelay', value: -1 * Second, written: '-1000ms' },
  ])('names the $option of $value it refused', async ({ option, value, written }) => {
    const { service } = stalledService([])
    close = () => service.onDestroy()

    const error = await service.acquire('k', { [option]: value }).catch((e: unknown) => e)

    expect((error as Error).message).toContain(`${option} "${written}"`)
  })

  it("takes a call's own durations over configured ones it could not run on", async () => {
    const { backend, log } = stalledService([])
    const configured = { ...DEFAULT_DIST_LOCK_OPTIONS, ttl: 0, wait: -1 * Millisecond, retryDelay: -1 * Millisecond }
    const service = new CaffeineDistLock(backend, configured, log)
    close = () => service.onDestroy()

    const lock = await service.acquire('k', { ttl: 1 * Minute, wait: 0, retryDelay: 0 })

    expect(lock.key).toBe('k')
  })

  it('ignores wait and retryDelay in tryAcquire, which does not wait', async () => {
    const { service } = stalledService([])
    close = () => service.onDestroy()

    const lock = await service.tryAcquire('k', { wait: -1 * Millisecond, retryDelay: Number.NaN })

    expect(lock?.key).toBe('k')
  })

  // Neither waits, so a wait the service could not run on is no reason to refuse them.
  it.each(['tryAcquire', 'once'] as const)('runs %s on its own ttl whatever the configured durations', async method => {
    const { backend, log } = stalledService([])
    const configured = { ...DEFAULT_DIST_LOCK_OPTIONS, ttl: 0, wait: -1 * Millisecond, retryDelay: Number.NaN }
    const service = new CaffeineDistLock(backend, configured, log)
    close = () => service.onDestroy()

    const own = { ttl: 1 * Minute }
    await (method === 'once' ? service.once('k', () => undefined, own) : service.tryAcquire('k', own))

    expect(await backend.tryAcquire('k', 1 * Minute)).toBeUndefined()
  })

  it.each(refusedDurations)(
    'refuses a $option of $value in $method when its signal already aborted',
    async ({ option, value, method }) => {
      const { service } = stalledService([])
      close = () => service.onDestroy()

      const asked = ask(service, method, { [option]: value, signal: AbortSignal.abort(new Error('gone')) })

      await expect(asked).rejects.toBeInstanceOf(ErrDistLockConfiguration)
    },
  )

  it.each(['wait', 'retryDelay'])('refuses a %s a fraction of a millisecond below 0', async option => {
    const { service } = stalledService([])
    close = () => service.onDestroy()

    await expect(service.acquire('k', { [option]: -0.5 * Millisecond })).rejects.toBeInstanceOf(
      ErrDistLockConfiguration,
    )
  })

  it('accepts a ttl of a fraction of a millisecond', async () => {
    const { service } = stalledService([])
    close = () => service.onDestroy()

    const lock = await service.acquire('k', { ttl: 0.5 * Millisecond, renew: false })

    expect(lock.key).toBe('k')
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

  // Many waiters on one key at a fixed pace keep the backend busy for as long as it is held.
  it.each([
    {
      name: 'doubles the pause after each attempt that finds the key held, up to 1 second',
      options: { wait: 5 * Second, retryDelay: 100 * Millisecond },
      random: 0,
      attempts: [0, 100, 300, 700, 1500, 2500, 3500, 4500, 5000],
    },
    {
      name: 'backs off from a retryDelay shorter than the default too',
      options: { wait: 100 * Millisecond, retryDelay: 5 * Millisecond },
      random: 0,
      attempts: [0, 5, 15, 35, 75, 100],
    },
    {
      name: 'spreads the grown pause by the jitter, not only the first',
      options: { wait: 1 * Second, retryDelay: 100 * Millisecond },
      random: 0.5,
      attempts: [0, 125, 375, 875, 1000],
    },
    {
      name: 'keeps a retryDelay longer than 1 second as the pause throughout',
      options: { wait: 10 * Second, retryDelay: 3 * Second },
      random: 0,
      attempts: [0, 3000, 6000, 9000, 10_000],
    },
    {
      name: 'adds the jitter on top of the 1 second a pause grows to',
      options: { wait: 5 * Second, retryDelay: 100 * Millisecond },
      random: 0.5,
      attempts: [0, 125, 375, 875, 1875, 3125, 4375, 5000],
    },
  ])('$name', async ({ options, random, attempts }) => {
    const { backend, service, to } = stalledService([])
    const start = Date.now()
    close = () => service.onDestroy()
    await backend.tryAcquire('k', 1 * Minute)
    vi.spyOn(Math, 'random').mockReturnValue(random)
    const at: number[] = []
    service.events.on('contended', () => at.push(Date.now() - start))

    const waiting = track(service.acquire('k', options))
    await to(options.wait)

    expect(at).toEqual(attempts)
    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
  })

  it('tries again without a pause when retryDelay is 0', async () => {
    const { backend, service, to } = stalledService([])
    const lease = (await backend.tryAcquire('k', 1 * Minute))!
    close = () => service.onDestroy()
    let contended = 0
    service.events.on('contended', () => {
      contended += 1
      if (contended === 5) {
        void backend.release(lease)
      }
    })

    const waiting = track(service.acquire('k', { retryDelay: 0 }))
    await to(0)

    expect(waiting.value?.key).toBe('k')
  })

  it('reports a wait of 0 as the budget the call had, not the default', async () => {
    const { backend, service, to } = stalledService([])
    close = () => service.onDestroy()
    await backend.tryAcquire('k', 1 * Minute)

    const attempt = track(service.acquire('k', { wait: 0 }))
    await to(0)

    expect(attempt.error).toBeInstanceOf(ErrLockNotAcquired)
    expect((attempt.error as ErrLockNotAcquired).wait).toBe(0)
  })

  it('makes a single attempt when the wait budget is zero', async () => {
    const lock = await newLock()
    await lock.acquire('orders:rebuild', { ttl: 1 * Minute })

    await expect(lock.acquire('orders:rebuild', { wait: 0 })).rejects.toBeInstanceOf(ErrLockNotAcquired)
  })

  it('names each caller waiting for a key after its own async context', async () => {
    const jobs = new AsyncLocalStorage<string>()
    const backend = new MemoryLockBackend({ holderName: () => jobs.getStore() ?? '' })
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
    close = () => service.onDestroy()
    const contended = Promise.withResolvers<void>()
    service.events.on('contended', () => contended.resolve())

    const a = await jobs.run('job-a', () => service.acquire('k'))
    // A pause far longer than the test: only the release ends it.
    const waiting = jobs.run('job-b', () => service.acquire('k', { wait: 1 * Minute, retryDelay: 1 * Minute }))
    await contended.promise
    await a.release()
    const b = await waiting

    expect(a.holderID.startsWith('job-a:')).toBe(true)
    expect(b.holderID.startsWith('job-b:')).toBe(true)
  })

  // A caller waiting in this process need not sit out its pause once the key is free: the service knows when it is.
  it("wakes a caller waiting for a key as soon as its holder's release lands", async () => {
    const { service, to } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const waiting = track(service.acquire('k'))

    await to(50)
    await holder.release()
    await to(50)

    expect(waiting.value?.key).toBe('k')
  })

  // Woken any earlier, the caller would find the key still held and start a longer pause.
  it('does not wake the caller before the backend has answered the release', async () => {
    const { backend, service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const waiting = track(service.acquire('k'))

    await to(50)
    backend.stalled.add('release')
    const releasing = track(holder.release())
    await to(80)

    expect(waiting.settled).toBe(false)
    expect(attempts).toEqual([0])

    backend.stalled.delete('release')
    backend.answer('release')
    await to(80)

    expect(releasing.settled).toBe(true)
    expect(waiting.value?.key).toBe('k')
  })

  it("wakes a caller waiting for a key when its holder's lease runs out", async () => {
    const { service, to } = waitingService()
    await service.tryAcquire('k', { ttl: 300 * Millisecond, renew: false })
    const waiting = track(service.acquire('k', { retryDelay: 1 * Second }))

    await to(300)

    expect(waiting.value?.key).toBe('k')
  })

  // The window keeps the key, so a caller woken by it would only find it held.
  it('wakes nobody when a once window ends', async () => {
    const { service, to, attempts } = waitingService()
    const ran = track(
      service.once('k', () => new Promise<void>(resolve => setTimeout(resolve, 50)), { ttl: 1 * Minute }),
    )
    await to(0)
    const waiting = track(service.acquire('k', { wait: 1 * Second }))

    await to(1000)

    expect(ran.value).toEqual({ executed: true, result: undefined })
    expect(attempts).toEqual([0, 100, 300, 700, 1000])
    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
  })

  it('wakes nobody when the release fails', async () => {
    const { backend, service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const waiting = track(service.acquire('k', { wait: 300 * Millisecond }))
    backend.failRelease = true

    await to(50)
    await holder.release().catch(() => undefined)
    await to(300)

    expect(attempts).toEqual([0, 100, 300])
    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
  })

  it('wakes nobody when the release times out, even once its answer comes late', async () => {
    const { backend, service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const waiting = track(service.acquire('k'))

    await to(50)
    backend.stalled.add('release')
    const releasing = track(holder.release())
    await to(50 + T)

    expect(releasing.error).toBeInstanceOf(ErrLockBackendTimeout)

    backend.stalled.delete('release')
    backend.answer('release')
    await to(299)

    expect(attempts).toEqual([0, 100])
    expect(waiting.settled).toBe(false)

    await to(300)

    expect(waiting.value?.key).toBe('k')
  })

  it('wakes once when a lock that lost its lease is released', async () => {
    const { service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k', { ttl: 300 * Millisecond, renew: false }))!
    const waiters = [
      track(service.acquire('k', { retryDelay: 1 * Second })),
      track(service.acquire('k', { retryDelay: 1 * Second })),
    ]

    await to(300)

    expect(waiters[0].value?.key).toBe('k')
    expect(waiters[1].settled).toBe(false)

    await holder.release()
    await to(301)

    // Both at 0. A second wake would have made the other try at 300.
    expect(attempts).toEqual([0, 0])
    expect(waiters[1].settled).toBe(false)
  })

  // Woken, the caller still backs off: a key taken again at once is not tried again at the shortest pause.
  it('keeps the doubled pause of a woken caller that finds the key taken again', async () => {
    const { backend, service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const waiting = track(service.acquire('k'))
    // Another replica takes the key before the woken caller asks: the event comes before the release resolves.
    service.events.on('release', () => void backend.tryAcquire('k', 1 * Minute))

    await to(50)
    await holder.release()
    await to(249)

    expect(attempts).toEqual([0, 50])

    await to(250)

    expect(attempts).toEqual([0, 50, 250])
    expect(waiting.settled).toBe(false)
  })

  // The first caller's pause began last: what counts is how long it has waited, not how long it has paused.
  it('wakes the caller that has waited longest, whatever pause it is in', async () => {
    const { service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const first = track(service.acquire('k', { retryDelay: 100 * Millisecond }))
    const second = track(service.acquire('k', { retryDelay: 1 * Second }))

    await to(150)
    await holder.release()
    await to(150)

    expect(first.value?.key).toBe('k')
    expect(second.settled).toBe(false)
    expect(attempts).toEqual([0, 0, 100])

    await first.value!.release()
    await to(150)

    expect(second.value?.key).toBe('k')
    expect(attempts).toEqual([0, 0, 100])
  })

  // Woken all at once, the callers would make an attempt each for every release: the square of their number.
  it('makes one attempt for each release, however many callers wait', async () => {
    const { backend, service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const callers = Array.from({ length: 50 }, (_, caller) => caller)
    const served: number[] = []
    const calls = callers.map(caller =>
      service.withLock('k', () => {
        served.push(caller)
      }),
    )

    await to(50)
    await holder.release()
    await Promise.all(calls)

    expect(served).toEqual(callers)
    expect(attempts).toEqual(callers.map(() => 0))
    // The holder's, the first one of each caller, and one for each release.
    expect(backend.sent.acquire).toBe(101)
  })

  it('leaves the others to their own pauses when the woken caller gives up', async () => {
    const { backend, service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const controller = new AbortController()
    const reason = new Error('gave up')
    const first = track(service.acquire('k', { signal: controller.signal }))
    const second = track(service.acquire('k'))

    await to(50)
    backend.stalled.add('acquire')
    await holder.release()
    await to(50)

    // The holder's, the first one of each caller, and that of the woken one, still on the wire.
    expect(backend.sent.acquire).toBe(4)

    controller.abort(reason)
    backend.stalled.delete('acquire')
    backend.answer('acquire')
    await to(99)

    expect(first.error).toBe(reason)
    expect(second.settled).toBe(false)
    expect(attempts).toEqual([0, 0])

    await to(100)

    expect(second.value?.key).toBe('k')
  })

  it('keeps the place of a woken caller when a newcomer takes the key first', async () => {
    const { service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const first = track(service.acquire('k', { retryDelay: 1 * Second }))
    const second = track(service.acquire('k', { retryDelay: 1 * Second }))
    let newcomer: ReturnType<typeof track<Lock>> | undefined
    // Asks before the woken caller does: the event comes before the release resolves.
    service.events.once('release', () => {
      newcomer = track(service.acquire('k'))
    })

    await to(50)
    await holder.release()
    await to(50)

    expect(newcomer?.value?.key).toBe('k')
    expect(first.settled).toBe(false)
    expect(second.settled).toBe(false)
    expect(attempts).toEqual([0, 0, 50])

    await to(60)
    await newcomer!.value!.release()
    await to(60)

    expect(first.value?.key).toBe('k')
    expect(second.settled).toBe(false)
    expect(attempts).toEqual([0, 0, 50])
  })

  it('passes over a caller that gave up while it waited', async () => {
    const { service, to } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const controller = new AbortController()
    const reason = new Error('gave up')
    const first = track(service.acquire('k', { signal: controller.signal }))
    const second = track(service.acquire('k', { retryDelay: 1 * Second }))

    await to(40)
    controller.abort(reason)
    await to(50)
    await holder.release()
    await to(50)

    expect(first.error).toBe(reason)
    expect(second.value?.key).toBe('k')
  })

  it('passes over a caller whose attempt is on the wire', async () => {
    const { backend, service, to } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const first = track(service.acquire('k', { retryDelay: 100 * Millisecond }))
    const second = track(service.acquire('k', { retryDelay: 1 * Second }))

    await to(99)
    backend.stalled.add('acquire')
    await to(100)
    backend.stalled.delete('acquire')
    await holder.release()
    await to(100)

    expect(second.value?.key).toBe('k')
    expect(first.settled).toBe(false)
  })

  it.each([
    { name: 'fails', timesOut: false },
    { name: 'times out', timesOut: true },
  ])('leaves the others to their own pauses when the attempt of the woken caller $name', async ({ timesOut }) => {
    const { backend, service, to, attempts } = waitingService()
    const holder = (await service.tryAcquire('k'))!
    const first = track(service.acquire('k', { retryDelay: 1 * Second }))
    const second = track(service.acquire('k', { retryDelay: 200 * Millisecond }))
    const failure = new Error('backend down')

    await to(50)
    if (timesOut) {
      backend.stalled.add('acquire')
    } else {
      vi.spyOn(backend, 'tryAcquire').mockRejectedValueOnce(failure)
    }
    await holder.release()
    await to(50)
    backend.stalled.delete('acquire')
    await to(199)

    if (timesOut) {
      expect(first.error).toBeInstanceOf(ErrLockBackendTimeout)
    } else {
      expect(first.error).toBe(failure)
    }
    expect(second.settled).toBe(false)
    expect(attempts).toEqual([0, 0])

    await to(200)

    expect(second.value?.key).toBe('k')
  })

  it('wakes one caller when a once action that throws gives the key back', async () => {
    const { service, to, attempts } = waitingService()
    const boom = new Error('boom')
    const ran = track(
      service.once('k', () => new Promise<void>((_, reject) => setTimeout(() => reject(boom), 50)), {
        ttl: 1 * Minute,
      }),
    )
    await to(0)
    const first = track(service.acquire('k', { retryDelay: 1 * Second }))
    const second = track(service.acquire('k', { retryDelay: 1 * Second }))

    await to(50)

    expect(ran.error).toBe(boom)
    expect(first.value?.key).toBe('k')
    expect(second.settled).toBe(false)
    expect(attempts).toEqual([0, 0])
  })

  it('does not wake a caller of another lock service on the same backend', async () => {
    const { backend, service, to } = waitingService()
    const other = new CaffeineDistLock(
      backend,
      { ...DEFAULT_DIST_LOCK_OPTIONS, backendTimeout: T },
      new RecordingLogger(),
    )
    close = () => Promise.all([service.onDestroy(), other.onDestroy()])
    const start = Date.now()
    const seen: number[] = []
    other.events.on('contended', () => seen.push(Date.now() - start))
    const holder = (await service.tryAcquire('k'))!
    const waiting = track(other.acquire('k'))

    await to(50)
    await holder.release()
    await to(99)

    expect(waiting.settled).toBe(false)
    expect(seen).toEqual([0])

    await to(100)

    expect(waiting.value?.key).toBe('k')
  })

  it('does not wake a caller waiting for another key', async () => {
    const { service, to, attempts } = waitingService()
    await service.tryAcquire('k')
    const other = (await service.tryAcquire('other'))!
    const waiting = track(service.acquire('k', { wait: 300 * Millisecond }))

    await to(50)
    await other.release()
    await to(300)

    expect(attempts).toEqual([0, 100, 300])
    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
  })

  it("wakes a caller waiting for a key when a renewal finds its holder's key taken", async () => {
    const { backend, service, to, attempts } = waitingService()
    await service.tryAcquire('k', { ttl: 300 * Millisecond })
    const waiting = track(service.acquire('k', { retryDelay: 1 * Second, wait: 2 * Second }))
    backend.stolen = true

    await to(100)

    expect(attempts).toEqual([0, 100])
    expect(waiting.settled).toBe(false)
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

  it('renews at each beat, reports each renewal nobody answers, and tells the holder at the deadline', async () => {
    const { backend, service, log, to } = gatedService(1 * Second)
    const outcomes: Array<ExtendContext['outcome']> = []
    const losses: LostMessage[] = []
    service.events.on('extend', ctx => outcomes.push(ctx.outcome))
    service.events.on('lost', message => losses.push(message))
    const timeouts = () => log.at('warn').filter(r => r.fields.err instanceof ErrLockBackendTimeout)

    const held = await service.acquire('k', { ttl: T })
    await to(59)

    expect(backend.extensions).toBe(2)
    expect(held.signal.aborted).toBe(false)

    await to(60)

    expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
    expect(backend.extensions).toBe(2)
    expect(outcomes).toEqual(['error', 'error'])
    expect(timeouts()).toHaveLength(2)

    // The renewals are refused only now, after the loss was announced: they add nothing to what was reported.
    backend.open()
    await to(60)

    expect((held.signal.reason as ErrLockLost).reason).toBe('lapsed')
    expect(losses.map(message => message.reason)).toEqual(['lapsed'])
    expect(outcomes).toEqual(['error', 'error'])
    expect(timeouts()).toHaveLength(2)
  })

  it('waits at disposal for an extension on the wire, even after its lease was announced lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const backend = new GatedBackend()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())

    const held = await service.acquire('k', { ttl: T, renew: false })
    track(held.extend(1 * Minute))
    await vi.advanceTimersByTimeAsync(60)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)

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

  // A lock that lost its holder id could neither renew nor release: the key would stay taken for a whole lease.
  it('keeps the holder id and frees the key after an extension when a lease is an object with getters', async () => {
    const lock = await newLock(new GetterLeaseBackend())
    const held = await lock.acquire('k', { ttl: 1 * Minute, renew: false })
    const holderID = held.holderID

    expect(await held.extend(2 * Minute)).toBe(true)
    expect(held.holderID).toBe(holderID)
    expect(await held.extend(3 * Minute)).toBe(true)

    await held.release()

    expect(await lock.tryAcquire('k')).toBeDefined()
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

  it('keeps the deadline when an extend asks for less than the lease has left', async () => {
    const lock = await newLock()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const held = await lock.acquire('k', { ttl: 1 * Minute, renew: false })
    const expiresAt = held.expiresAt

    expect(await held.extend(50 * Millisecond)).toBe(true)
    expect(held.expiresAt).toBe(expiresAt)

    await vi.advanceTimersByTimeAsync(50)

    expect(held.signal.aborted).toBe(false)
  })

  // Answered `true`, a NaN leaves a lock that can never tell its lease ran out.
  it.each([0, -1 * Second, Number.NaN, Infinity])(
    'refuses to extend a lease by %s, and leaves it as it was',
    async ttl => {
      const { backend, service, to } = stalledService([])
      close = () => service.onDestroy()
      const onExtend = vi.fn()
      service.events.on('extend', onExtend)
      const lock = await service.acquire('k', { ttl: 1 * Minute, renew: false })
      const expiresAt = lock.expiresAt

      const extended = track(lock.extend(ttl))
      await to(0)

      expect(extended.error).toBeInstanceOf(ErrDistLockConfiguration)
      expect(backend.sent.extend).toBe(0)
      expect(onExtend).not.toHaveBeenCalled()
      expect(lock.expiresAt).toBe(expiresAt)
      expect(lock.lost).toBe(false)
    },
  )

  // `false` would say the lease was lost, and hide the mistake for as long as the lock is.
  it('refuses to extend a released lock by a ttl of 0 too', async () => {
    const { service } = stalledService([])
    close = () => service.onDestroy()
    const lock = await service.acquire('k')
    await lock.release()

    await expect(lock.extend(0)).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  // The lease's duration is what every renewal runs on: one spoiled by a refused call would lose the lock.
  it('keeps renewing on the duration it was acquired with after it refused to extend by 0', async () => {
    const { backend, service, to } = stalledService([])
    close = () => service.onDestroy()
    const lock = await service.acquire('k', { ttl: 300 * Millisecond })

    await expect(lock.extend(0)).rejects.toBeInstanceOf(ErrDistLockConfiguration)
    await to(250)

    expect(backend.ttls).toEqual([300, 300])
  })

  it('refuses a ttl of 0 at once while another extension is on the wire, and applies that one', async () => {
    const { backend, service, to } = stalledService(['extend'])
    close = () => service.onDestroy()
    const start = Date.now()
    const lock = await service.acquire('k', { ttl: 1 * Second, renew: false })
    const landing = track(lock.extend(1 * Minute))
    await to(10)

    const refused = track(lock.extend(0))
    await to(10)

    expect(refused.error).toBeInstanceOf(ErrDistLockConfiguration)
    expect(landing.settled).toBe(false)

    backend.answer('extend')
    await to(20)

    expect(landing.value).toBe(true)
    expect(lock.expiresAt).toBe(start + 10 + 1 * Minute)
  })

  it('refuses to extend a lost lock by a ttl of 0 too', async () => {
    const { service, to } = stalledService([])
    close = () => service.onDestroy()
    const lock = await service.acquire('k', { ttl: T, renew: false })
    await to(T)

    expect(lock.signal.reason).toBeInstanceOf(ErrLockLost)
    await expect(lock.extend(0)).rejects.toBeInstanceOf(ErrDistLockConfiguration)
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

  it('aborts the signal the backend was handed when the caller aborts', async () => {
    const { backend, service, to } = stalledService(['acquire'])
    const controller = new AbortController()
    const reason = new Error('caller went away')

    const attempt = track(service.tryAcquire('orders:rebuild', { signal: controller.signal }))
    await to(T / 2)
    controller.abort(reason)
    await to(T / 2)

    expect(attempt.error).toBe(reason)
    expect(backend.signals).toHaveLength(1)
    expect(backend.signals[0]?.reason).toBe(reason)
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

describe('IDistLock', () => {
  it('is the DistLock key for the unnamed instance', () => {
    expect(IDistLock()).toBe(DistLock)
    expect(IDistLock('default')).toBe(DistLock)
  })

  it('is one key per named instance', () => {
    expect(IDistLock('reports')).toBe(IDistLock('reports'))
    expect(IDistLock('reports')).not.toBe(IDistLock('orders'))
    expect(IDistLock('reports')).not.toBe(DistLock)
  })
})

describe('backend timeout', () => {
  it('rejects tryAcquire with ErrLockBackendTimeout when the backend does not answer in time (ISS-94)', async () => {
    const { service, log, to } = stalledService(['acquire'])

    const attempt = track(service.tryAcquire('k'))
    await to(T - 1)

    expect(attempt.settled).toBe(false)

    await to(T)

    expect(attempt.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(attempt.error).toMatchObject({
      code: 'ERR_LOCK_BACKEND_TIMEOUT',
      key: 'k',
      operation: 'acquire',
      timeout: T,
    })
    expect(log.at('warn')).toHaveLength(1)
    expect(log.at('warn')[0].fields).toMatchObject({ operation: 'acquire' })
    expect(log.at('warn')[0].fields.err).toBe(attempt.error)
  })

  it('gives a backend call five seconds by default', async () => {
    const { backend, log, to } = stalledService(['acquire'])
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, log)

    const attempt = track(service.tryAcquire('k'))
    await to(4_999)

    expect(attempt.settled).toBe(false)

    await to(5_000)

    expect(attempt.error).toBeInstanceOf(ErrLockBackendTimeout)
  })

  it('aborts the signal the backend was handed when the call times out', async () => {
    const { backend, service, to } = stalledService(['acquire'])

    const attempt = track(service.tryAcquire('k'))
    await to(T)

    expect(attempt.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(backend.signals[0]?.reason).toBe(attempt.error)
  })

  it('fails acquire at the first timed-out attempt, with wait budget left', async () => {
    const { backend, service, to } = stalledService(['acquire'])

    const attempt = track(service.acquire('k', { wait: 10 * Second }))
    await to(T - 1)

    expect(attempt.settled).toBe(false)

    await to(T)

    expect(attempt.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(backend.sent.acquire).toBe(1)
  })

  it('hands back a key the backend granted after the caller gave up', async () => {
    const { backend, service, to } = stalledService(['acquire'])

    const attempt = track(service.tryAcquire('k'))
    await to(T)

    expect(attempt.error).toBeInstanceOf(ErrLockBackendTimeout)

    backend.stalled.delete('acquire')
    const released = backend.nextCall('release')
    backend.answer('acquire')
    await released
    await to(T)

    expect(await service.tryAcquire('k')).toBeDefined()
  })

  it('logs a failed hand-back of a key granted after the caller gave up', async () => {
    const { backend, service, log, to } = stalledService(['acquire'])
    backend.failRelease = true

    track(service.tryAcquire('k'))
    await to(T)
    const released = backend.nextCall('release')
    backend.answer('acquire')
    await released
    await to(T)

    expect(log.at('warn').map(r => r.fields.operation)).toEqual(['acquire', 'release'])
  })

  it('stops an attempt when the caller aborts, and hands back a late grant', async () => {
    const { backend, service, log, to } = stalledService(['acquire'])
    const controller = new AbortController()
    const reason = new Error('caller went away')

    const attempt = track(service.tryAcquire('k', { signal: controller.signal }))
    await to(T / 2)
    controller.abort(reason)
    await to(T / 2)

    expect(attempt.error).toBe(reason)
    expect(log.at('warn')).toEqual([])
    expect(backend.signals[0]?.aborted).toBe(true)

    const released = backend.nextCall('release')
    backend.answer('acquire')
    await released

    expect(backend.sent.release).toBe(1)
  })

  it('does not hand back a key granted after the service was disposed', async () => {
    const { backend, service, log, to } = stalledService(['acquire'])

    track(service.tryAcquire('k'))
    await to(T)
    await service.onDestroy()
    backend.answer('acquire')
    await to(T)

    expect(backend.sent.release).toBe(0)
    expect(log.at('warn').map(r => r.fields.operation)).toEqual(['acquire', 'acquire'])
  })

  it('waits at disposal for a hand-back on the wire, for at most the backend timeout', async () => {
    const { backend, service, to } = stalledService(['acquire', 'release'])

    track(service.tryAcquire('k'))
    await to(T)
    backend.answer('acquire')
    await to(T)

    expect(backend.sent.release).toBe(1)

    const disposal = track(service.onDestroy())
    await to(2 * T - 1)

    expect(disposal.settled).toBe(false)

    await to(2 * T)

    expect(disposal).toEqual({ settled: true, value: undefined })
  })

  it('rejects extend with ErrLockBackendTimeout and keeps the lease', async () => {
    const { backend, service, log, to } = stalledService([])
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!
    backend.stalled.add('extend')

    const extending = track(held.extend())
    await to(T - 1)

    expect(extending.settled).toBe(false)

    await to(T)

    expect(extending.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(extending.error).toMatchObject({ operation: 'extend' })
    expect(held.lost).toBe(false)
    expect(held.signal.aborted).toBe(false)
    expect(log.at('warn')).toHaveLength(1)
    expect(log.at('warn')[0].fields).toMatchObject({ operation: 'extend' })
    expect(log.at('warn')[0].fields.err).toBe(extending.error)
  })

  it('applies an extension that answers after its timeout', async () => {
    const { backend, service, to } = stalledService([])
    const start = Date.now()
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!
    backend.stalled.add('extend')

    const extending = track(held.extend(2 * Minute))
    await to(T)

    expect(extending.error).toBeInstanceOf(ErrLockBackendTimeout)

    backend.answer('extend')
    await to(T)

    expect(held.expiresAt).toBe(start + T + 2 * Minute)
  })

  it('reports a loss that answers after the extension timed out', async () => {
    const { backend, service, to } = stalledService([])
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!
    backend.stalled.add('extend')
    backend.stolen = true

    track(held.extend())
    await to(T)
    backend.answer('extend')
    await to(T)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as ErrLockLost).reason).toBe('taken')
  })

  // Renewals leave at 100, 200 and 300, and each times out 60 later.
  it('sends the next renewal at its beat while a timed-out one is unanswered, and keeps the lease', async () => {
    const { backend, service, start, to } = gatedService()
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!

    await to(199)

    expect(backend.extensions).toBe(1)

    await to(200)

    expect(backend.extensions).toBe(2)

    backend.answer(2, true)
    await to(300)

    expect(held.expiresAt).toBe(start + 500)
    expect(held.lost).toBe(false)
  })

  it('gives a renewal a third of the lease to be answered when the backend timeout is longer', async () => {
    const { backend, service, log, to } = gatedService(1 * Second)
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!

    await to(199)

    expect(log.at('warn')).toEqual([])

    await to(200)

    expect(log.at('warn')).toHaveLength(1)
    expect(log.at('warn')[0].fields.err).toBeInstanceOf(ErrLockBackendTimeout)
    expect(log.at('warn')[0].fields.err).toMatchObject({ operation: 'extend', timeout: 100 })
    expect(backend.extensions).toBe(2)

    backend.answer(2, true)
    await to(300)

    expect(held.lost).toBe(false)
  })

  it('keeps the later deadline when a timed-out renewal is answered after the next one', async () => {
    const { backend, service, start, to } = gatedService()
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    await to(200)

    backend.answer(2, true)
    await to(200)
    backend.answer(1, true)
    await to(200)

    expect(held.expiresAt).toBe(start + 500)
  })

  it('keeps the lease on a late answer while the next renewal is unanswered', async () => {
    const { backend, service, start, to } = gatedService()
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    await to(250)

    backend.answer(1, true)
    await to(300)

    expect(held.expiresAt).toBe(start + 400)
    expect(held.lost).toBe(false)
    expect(backend.extensions).toBe(3)
  })

  // Counted from the late answer instead, the next renewal would leave at 290.
  it('sends the next renewal at its beat when a timed-out one is answered just before it', async () => {
    const { backend, service, to } = gatedService()
    await service.tryAcquire('k', { ttl: 300 * Millisecond })
    await to(190)

    backend.answer(1, true)
    await to(199)

    expect(backend.extensions).toBe(1)

    await to(200)

    expect(backend.extensions).toBe(2)
  })

  // An extension never brings a key back, so a refusal is the last word on it, whichever answer is read first.
  it('ends the lease when a timed-out renewal is refused after the next one was granted', async () => {
    const { backend, service, to } = gatedService()
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    await to(200)

    backend.answer(2, true)
    await to(200)

    expect(held.lost).toBe(false)

    backend.answer(1, false)
    await to(200)

    expect(held.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((held.signal.reason as ErrLockLost).reason).toBe('taken')
  })

  it('releases a lock whose renewal never answers, after the backend timeout (ISS-96)', async () => {
    const { backend, service, to } = stalledService(['extend'])
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    const reached = backend.nextCall('extend')
    await to(100)
    await reached

    const releasing = track(held.release())
    await to(100 + T - 1)

    expect(releasing.settled).toBe(false)
    expect(backend.sent.release).toBe(0)

    await to(100 + T)

    expect(releasing).toEqual({ settled: true, value: true })
    expect(backend.sent.release).toBe(1)
  })

  it('rejects release with ErrLockBackendTimeout', async () => {
    const { service, log, to } = stalledService(['release'])
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!

    const releasing = track(held.release())
    await to(T)

    expect(releasing.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(releasing.error).toMatchObject({ operation: 'release' })
    expect(log.at('warn')).toHaveLength(1)
    expect(log.at('warn')[0].fields).toMatchObject({ operation: 'release' })
  })

  it('releases within twice the backend timeout when the renewal and the release both stall', async () => {
    const { backend, service, to } = stalledService(['extend', 'release'])
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    const reached = backend.nextCall('extend')
    await to(100)
    await reached

    const releasing = track(held.release())
    await to(100 + 2 * T - 1)

    expect(releasing.settled).toBe(false)

    await to(100 + 2 * T)

    expect(releasing.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(releasing.error).toMatchObject({ operation: 'release' })
  })

  it('releases at once when the renewal on the wire has timed out', async () => {
    const { backend, service, to } = stalledService(['extend'])
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    await to(170)

    const releasing = track(held.release())
    await to(170)

    expect(releasing).toEqual({ settled: true, value: true })
    expect(backend.sent.release).toBe(1)
  })

  it('does not wait at disposal for a renewal that has timed out', async () => {
    const { backend, service, to } = stalledService(['extend'])
    await service.acquire('k', { ttl: 300 * Millisecond })
    await to(170)

    const disposal = track(service.onDestroy())
    await to(170)

    expect(disposal).toEqual({ settled: true, value: undefined })
    expect(backend.sent.release).toBe(1)
  })

  it('does not wait at disposal for an extension that a released lock already waited for', async () => {
    const { backend, service, to } = stalledService(['extend'])
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    const reached = backend.nextCall('extend')
    await to(100)
    await reached

    const releasing = track(held.release())
    await to(100 + T)

    expect(releasing).toEqual({ settled: true, value: true })

    const disposal = track(service.onDestroy())
    await to(100 + T)

    expect(disposal).toEqual({ settled: true, value: undefined })
  })

  it('reports no loss when the key is gone because this lock released it before a late extension answered', async () => {
    const { backend, service, log, to } = stalledService(['extend'])
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    const reached = backend.nextCall('extend')
    await to(100)
    await reached

    const releasing = track(held.release())
    await to(100 + T)

    expect(releasing).toEqual({ settled: true, value: true })

    backend.answer('extend')
    await to(100 + T)

    expect(log.at('warn').filter(r => r.fields.reason === 'taken')).toEqual([])
    expect(held.signal.reason).not.toBeInstanceOf(ErrLockLost)
  })
})

describe('withLock release', () => {
  it("returns the action's result when the release after it fails", async () => {
    const backend = new FaultyBackend()
    const log = new RecordingLogger()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, log)
    backend.failRelease = true

    await expect(service.withLock('k', () => 'done')).resolves.toBe('done')
    expect(log.at('warn')).toHaveLength(1)
    expect(log.at('warn')[0].fields).toMatchObject({ operation: 'release' })
  })

  it("rejects with the action's error when the release after it fails", async () => {
    const backend = new FaultyBackend()
    const log = new RecordingLogger()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, log)
    backend.failRelease = true
    const boom = new Error('boom')

    await expect(service.withLock('k', () => Promise.reject(boom))).rejects.toBe(boom)
    expect(log.at('warn')).toHaveLength(1)
    expect(log.at('warn')[0].fields).toMatchObject({ operation: 'release' })
  })

  it("returns the action's result when the release after it times out", async () => {
    const { service, to } = stalledService(['release'])

    const running = track(service.withLock('k', () => 'done'))
    await to(T - 1)

    expect(running.settled).toBe(false)

    await to(T)

    expect(running.value).toBe('done')
  })
})

describe('what a release answers', () => {
  it('resolves true from the release that frees the key and false at once from a second one', async () => {
    const { backend, service, to } = stalledService(['release'])
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!
    const reached = backend.nextCall('release')
    const first = track(held.release())
    await reached

    expect(await held.release()).toBe(false)
    expect(first.settled).toBe(false)
    expect(backend.sent.release).toBe(1)

    backend.answer('release')
    await to(0)

    expect(first).toEqual({ settled: true, value: true })
    expect(await held.release()).toBe(false)
  })

  it('resolves false from the release that finds the key taken', async () => {
    const backend = new FaultyBackend()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
    const held = (await service.tryAcquire('k'))!
    backend.stolen = true

    expect(await held.release()).toBe(false)
  })

  it('resolves true from a late release that still freed the key, and reports the lapse', async () => {
    const { start } = fakeClock()
    // The backend's clock stands still, so the key is still this holder's when the holder's clock says it ran out.
    const backend = new MemoryLockBackend({ clock: new ManualClock() })
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
    const lost: LostMessage[] = []
    service.events.on('lost', message => void lost.push(message))
    const held = (await service.tryAcquire('k', { ttl: 20 * Millisecond, renew: false }))!
    vi.setSystemTime(start + 40)

    expect(await held.release()).toBe(true)
    expect(lost.map(message => message.reason)).toEqual(['lapsed'])
  })

  it('resolves true from a release that freed the key after its loss was announced, and announces nothing more', async () => {
    const { to } = fakeClock()
    // The backend's clock stands still, so the key is still this holder's when the holder's timer finds it lapsed.
    const backend = new MemoryLockBackend({ clock: new ManualClock() })
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
    const lost: LostMessage[] = []
    service.events.on('lost', message => void lost.push(message))
    const held = (await service.tryAcquire('k', { ttl: 20 * Millisecond, renew: false }))!
    await to(20)
    expect(lost.map(message => message.reason)).toEqual(['lapsed'])

    expect(await held.release()).toBe(true)
    expect(lost).toHaveLength(1)
  })

  it('resolves false from a lock already lost when the backend fails the release, and logs the failure', async () => {
    const { to } = fakeClock()
    const backend = new FaultyBackend()
    const log = new RecordingLogger()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, log)
    const held = (await service.tryAcquire('k', { ttl: 20 * Millisecond, renew: false }))!
    const down = new Error('backend down')
    backend.release = () => Promise.reject(down)
    await to(20)

    expect(await held.release()).toBe(false)
    const failures = log.at('warn').filter(record => record.fields.operation === 'release')
    expect(failures).toHaveLength(1)
    expect(failures[0].fields.err).toBe(down)
  })

  it('resolves false from a lock already lost when the backend does not answer the release', async () => {
    const { service, to } = stalledService(['release'])
    const held = (await service.tryAcquire('k', { ttl: 20 * Millisecond, renew: false }))!
    await to(20)

    const releasing = track(held.release())
    await to(20 + T)

    expect(releasing).toEqual({ settled: true, value: false })
  })

  it('lets the loss out of an `await using` block when the release after it fails', async () => {
    const { to } = fakeClock()
    const backend = new FaultyBackend()
    const log = new RecordingLogger()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, log)
    backend.failRelease = true
    const work = async (): Promise<void> => {
      await using held = await service.acquire('k', { ttl: 20 * Millisecond, renew: false })
      await to(20)
      held.signal.throwIfAborted()
    }

    await expect(work()).rejects.toBeInstanceOf(ErrLockLost)
    // The release was sent, and failed.
    expect(log.at('warn').filter(record => record.fields.operation === 'release')).toHaveLength(1)
  })

  // Nobody was told of the loss, so the failure hides nothing.
  it('rejects from a lock that ran out unnoticed when the backend fails the release', async () => {
    const { start } = fakeClock()
    const backend = new FaultyBackend()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
    const held = (await service.tryAcquire('k', { ttl: 20 * Millisecond, renew: false }))!
    const down = new Error('backend down')
    backend.release = () => Promise.reject(down)
    vi.setSystemTime(start + 40)

    await expect(held.release()).rejects.toBe(down)
  })

  it('resolves false from a lock whose key was taken when the backend fails the release', async () => {
    const backend = new FaultyBackend()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!
    backend.stolen = true
    expect(await held.extend()).toBe(false)
    backend.failRelease = true

    expect(await held.release()).toBe(false)
  })

  it('resolves false from a lock whose once action has ended', async () => {
    const lock = await newLock()
    const ran = await lock.once('job', held => held, { ttl: 1 * Minute })
    const kept = ran.result!

    expect(await kept.release()).toBe(false)
    expect(await lock.tryAcquire('job')).toBeUndefined()
  })

  it("returns the action's result from withLock when the release finds the key taken", async () => {
    const backend = new FaultyBackend()
    const service = new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())

    await expect(
      service.withLock('k', () => {
        backend.stolen = true
        return 'done'
      }),
    ).resolves.toBe('done')
  })

  // The store dropped the key, so it is free: the caller waiting in this process need not sit out its pause.
  it('wakes a caller waiting for a key when the release finds that the store lost it', async () => {
    const { to } = fakeClock()
    let store = new MemoryLockBackend()
    const service = new CaffeineDistLock(
      {
        tryAcquire: (key, ttl) => store.tryAcquire(key, ttl),
        extend: (lease, ttl) => store.extend(lease, ttl),
        release: lease => store.release(lease),
      },
      DEFAULT_DIST_LOCK_OPTIONS,
      new RecordingLogger(),
    )
    close = () => service.onDestroy()
    const holder = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!
    const waiting = track(service.acquire('k', { wait: 1 * Minute, retryDelay: 1 * Minute }))
    await to(50)
    store = new MemoryLockBackend()

    expect(await holder.release()).toBe(false)
    await to(50)

    expect(waiting.value?.key).toBe('k')
  })
})

describe('one extension at a time', () => {
  // A backend timeout longer than every scenario here, so no call is cut short by it.
  async function renewalOnTheWire() {
    const ctx = stalledService(['extend'], 1 * Second)
    const held = (await ctx.service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    const reached = ctx.backend.nextCall('extend')
    await ctx.to(100)
    await reached

    return { ...ctx, held }
  }

  it('sends an explicit extend only after the renewal on the wire answers', async () => {
    const { backend, held, to } = await renewalOnTheWire()

    const extending = track(held.extend(1 * Minute))
    await to(100)

    expect(backend.sent.extend).toBe(1)

    backend.stalled.delete('extend')
    backend.answer('extend')
    await to(100)

    expect(backend.sent.extend).toBe(2)
    expect(extending.value).toBe(true)
  })

  it('skips renewal beats while an explicit extend is on the wire', async () => {
    const { backend, service, to } = stalledService(['extend'], 1 * Second)
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!

    const extending = track(held.extend(1 * Second))
    await to(250)

    expect(backend.sent.extend).toBe(1)

    backend.answer('extend')
    await to(250)

    expect(extending.value).toBe(true)
  })

  it('resolves false from an extend queued behind a renewal when the lock is released meanwhile', async () => {
    const { backend, held, to } = await renewalOnTheWire()

    const extending = track(held.extend())
    track(held.release())
    backend.answer('extend')
    await to(100)

    expect(extending.value).toBe(false)
    expect(backend.sent.extend).toBe(1)
    expect(backend.sent.release).toBe(1)
  })

  it('waits at release for an explicit extend on the wire', async () => {
    const { backend, service, to } = stalledService(['extend'], 1 * Second)
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!

    track(held.extend(1 * Minute))
    const releasing = track(held.release())
    await to(0)

    expect(releasing.settled).toBe(false)
    expect(backend.sent.release).toBe(0)

    backend.answer('extend')
    await to(0)

    expect(releasing).toEqual({ settled: true, value: true })
    expect(backend.sent.release).toBe(1)
  })

  it('renews on the duration an extend queued without one finds when it is sent', async () => {
    const { backend, held, to } = await renewalOnTheWire()

    track(held.extend(1 * Minute))
    track(held.extend())
    backend.stalled.delete('extend')
    backend.answer('extend')
    await to(100)

    expect(backend.ttls).toEqual([300, 60_000, 60_000])
  })

  it('frees the key at release after an extend queued behind a renewal', async () => {
    const { backend, service, held, to } = await renewalOnTheWire()

    const extending = track(held.extend())
    backend.stalled.delete('extend')
    backend.answer('extend')
    await to(100)

    expect(extending.value).toBe(true)

    await held.release()

    expect(await service.tryAcquire('k')).toBeDefined()
  })

  it('holds an extend back while the next renewal is on the wire, though a timed-out one is answered', async () => {
    const { backend, service, to } = gatedService()
    const held = (await service.tryAcquire('k', { ttl: 300 * Millisecond }))!
    await to(210)

    backend.answer(1, true)
    await to(210)
    const extending = track(held.extend(1 * Minute))
    await to(210)

    expect(backend.extensions).toBe(2)

    backend.answer(2, true)
    await to(210)

    expect(backend.extensions).toBe(3)

    backend.answer(3, true)
    await to(210)

    expect(extending.value).toBe(true)
  })

  it('sends an extend queued behind one that is never answered once that one times out', async () => {
    const { backend, service, to } = gatedService(1 * Second)
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!

    const first = track(held.extend(1 * Minute))
    await to(500)
    const second = track(held.extend(1 * Minute))
    await to(999)

    expect(backend.extensions).toBe(1)

    await to(1000)

    expect(first.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(backend.extensions).toBe(2)
    expect(second.settled).toBe(false)

    backend.answer(2, true)
    await to(1000)

    expect(second.value).toBe(true)
  })

  // Counted from when it is sent instead, its caller would wait for the dead call and then for a whole timeout more.
  it('rejects an extend queued behind one that is never answered at its own timeout, counted from the call', async () => {
    const { backend, service, to } = gatedService(1 * Second)
    const held = (await service.tryAcquire('k', { ttl: 1 * Minute, renew: false }))!

    track(held.extend(1 * Minute))
    await to(500)
    const second = track(held.extend(1 * Minute))
    await to(1499)

    expect(backend.extensions).toBe(2)
    expect(second.settled).toBe(false)

    await to(1500)

    expect(second.error).toBeInstanceOf(ErrLockBackendTimeout)
  })

  it('renews on the duration of the extend that landed last, and keeps the later deadline of the other', async () => {
    const { backend, service, start, to } = gatedService(5 * Second)
    const held = (await service.tryAcquire('k', { ttl: 30 * Second }))!
    const first = track(held.extend(1 * Minute))
    await to(4 * Second)
    track(held.extend(10 * Minute))
    await to(5 * Second)

    expect(first.error).toBeInstanceOf(ErrLockBackendTimeout)

    backend.answer(2, true)
    await to(6 * Second)
    backend.answer(1, true)
    await to(6 * Second)

    expect(held.expiresAt).toBe(start + 5 * Second + 10 * Minute)

    // The next renewal was set when the 10 minutes landed, a third of them later. From it on, a third of one minute.
    await to(205 * Second)

    expect(backend.extensions).toBe(3)

    backend.answer(3, true)
    await to(225 * Second - 1)

    expect(backend.extensions).toBe(3)

    await to(225 * Second)

    expect(backend.extensions).toBe(4)
  })
})

describe('disposal', () => {
  /** Another replica on the same backend. */
  function replica(backend: DistLockBackend): CaffeineDistLock {
    return new CaffeineDistLock(backend, DEFAULT_DIST_LOCK_OPTIONS, new RecordingLogger())
  }

  it.each([
    { method: 'tryAcquire', renew: true },
    { method: 'acquire', renew: true },
    { method: 'acquire', renew: false },
  ] as const)('releases a lock held from $method (renew: $renew), and aborts its signal', async ({ method, renew }) => {
    const { backend, service } = stalledService([])
    const held = (await service[method]('k', { ttl: 1 * Minute, renew }))!

    await service.onDestroy()

    expect(held.lost).toBe(true)
    expect((held.signal.reason as DOMException).name).toBe('AbortError')
    expect(await replica(backend).tryAcquire('k')).toBeDefined()
  })

  it('releases the lock of a withLock action still running, and lets the action finish', async () => {
    const { backend, service } = stalledService([])
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()

    const running = service.withLock('k', async () => {
      started.resolve()
      await finish.promise

      return 'done'
    })
    await started.promise
    await service.onDestroy()

    expect(await replica(backend).tryAcquire('k')).toBeDefined()

    finish.resolve()

    expect(await running).toBe('done')
    expect(backend.sent.release).toBe(1)
  })

  it('leaves the window of a once action still running, and stops renewing it', async () => {
    const { backend, service, to } = stalledService([])
    const started = Promise.withResolvers<Lock>()
    const finish = Promise.withResolvers<void>()

    const running = service.once(
      'k',
      async lock => {
        started.resolve(lock)
        await finish.promise
      },
      { ttl: 300 * Millisecond, renew: true },
    )
    const lock = await started.promise
    // One renewal lands at a third of the lease, so the window now ends at 400.
    await to(100)
    await service.onDestroy()

    expect(await replica(backend).tryAcquire('k')).toBeUndefined()

    await to(399)

    expect(lock.signal.aborted).toBe(false)

    await to(400)

    expect(lock.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((lock.signal.reason as ErrLockLost).reason).toBe('lapsed')
    expect(backend.sent.extend).toBe(1)

    finish.resolve()
    await running
  })

  it.each(['acquire', 'withLock'] as const)('wakes a caller waiting in %s', async method => {
    const { backend, service, to } = stalledService([])
    await replica(backend).tryAcquire('k', { ttl: 1 * Minute })
    const options = { wait: 10 * Second, retryDelay: 5 * Second }

    const waiting = track<unknown>(
      method === 'acquire' ? service.acquire('k', options) : service.withLock('k', () => 'ran', options),
    )
    await to(0)
    await service.onDestroy()
    await to(0)

    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
    expect((waiting.error as ErrLockNotAcquired).reason).toBe('shutdown')
    expect((waiting.error as ErrLockNotAcquired).key).toBe('k')
    expect((waiting.error as ErrLockNotAcquired).wait).toBe(10 * Second)
    // The other replica's, and the one the caller made before it waited.
    expect(backend.sent.acquire).toBe(2)
  })

  it('refuses every caller waiting for a key at disposal, not only the one a release wakes', async () => {
    const { backend, service, to } = waitingService()
    await service.tryAcquire('k')
    const waiters = [1, 2, 3].map(() => track(service.acquire('k', { retryDelay: 1 * Second })))

    await to(50)
    await service.onDestroy()
    await to(50)

    expect(waiters.map(waiter => (waiter.error as ErrLockNotAcquired | undefined)?.reason)).toEqual([
      'shutdown',
      'shutdown',
      'shutdown',
    ])
    expect(backend.sent.acquire).toBe(4)
  })

  it.each(['acquire', 'tryAcquire', 'once'] as const)(
    'hands back a key granted to %s while the service was being disposed',
    async method => {
      const { backend, service, to } = stalledService(['acquire'])
      let ran = false

      const call = track<unknown>(
        method === 'once'
          ? service.once('k', () => {
              ran = true
            })
          : service[method]('k'),
      )
      await to(0)
      const disposal = service.onDestroy()
      backend.stalled.delete('acquire')
      backend.answer('acquire')
      await disposal
      await to(0)

      if (method === 'tryAcquire') {
        expect(call).toStrictEqual({ settled: true, value: undefined })
      } else {
        expect(call.error).toBeInstanceOf(ErrLockNotAcquired)
        expect((call.error as ErrLockNotAcquired).reason).toBe('shutdown')
        expect((call.error as ErrLockNotAcquired).wait).toBe(method === 'once' ? 0 : DEFAULT_DIST_LOCK_OPTIONS.wait)
      }
      expect(ran).toBe(false)
      expect(await replica(backend).tryAcquire('k')).toBeDefined()
    },
  )

  it.each(emptyKeyCalls)('refuses an empty key in $method once disposed', async ({ call }) => {
    const { service } = stalledService([])
    await service.onDestroy()

    await expect(call(service)).rejects.toBeInstanceOf(ErrDistLockConfiguration)
  })

  it.each(['tryAcquire', 'acquire', 'withLock', 'once'] as const)(
    'refuses a ttl of 0 in %s once disposed',
    async method => {
      const { service } = stalledService([])
      await service.onDestroy()

      const asked =
        method === 'once' ? service.once('k', () => undefined, { ttl: 0 }) : ask(service, method, { ttl: 0 })

      await expect(asked).rejects.toBeInstanceOf(ErrDistLockConfiguration)
    },
  )

  it.each(refusedDurations.filter(({ option }) => option !== 'ttl'))(
    'refuses a $option of $value in $method once disposed',
    async ({ option, value, method }) => {
      const { service } = stalledService([])
      await service.onDestroy()

      await expect(ask(service, method, { [option]: value })).rejects.toBeInstanceOf(ErrDistLockConfiguration)
    },
  )

  // The key really is another holder's, so the work is claimed: shutdown changes nothing about that answer.
  it('skips a once whose key another holder has, even while the service is disposed', async () => {
    const { backend, service, to } = stalledService([])
    await replica(backend).tryAcquire('k', { ttl: 1 * Minute })
    backend.stalled.add('acquire')

    const call = track(service.once('k', () => 'ran'))
    await to(0)
    const disposal = service.onDestroy()
    backend.answer('acquire')
    await disposal
    await to(0)

    expect(call).toEqual({ settled: true, value: { executed: false } })
  })

  it('grants nothing once disposed', async () => {
    const { backend, service } = stalledService([])
    let ran = 0
    const action = (): void => {
      ran += 1
    }
    await service.onDestroy()

    await expect(service.acquire('k')).rejects.toMatchObject({ code: 'ERR_LOCK_NOT_ACQUIRED', reason: 'shutdown' })
    await expect(service.withLock('k', action)).rejects.toMatchObject({
      code: 'ERR_LOCK_NOT_ACQUIRED',
      reason: 'shutdown',
    })
    // `{ executed: false }` would say that another caller has the work.
    await expect(service.once('k', action)).rejects.toMatchObject({ code: 'ERR_LOCK_NOT_ACQUIRED', reason: 'shutdown' })
    expect(await service.tryAcquire('k')).toBeUndefined()

    expect(ran).toBe(0)
    expect(backend.sent.acquire).toBe(0)
  })

  it('is disposed within twice the backend timeout when the backend answers nothing', async () => {
    const { backend, service, to } = stalledService(['extend', 'release'])
    await service.acquire('k', { ttl: 300 * Millisecond })
    await to(100)

    expect(backend.sent.extend).toBe(1)

    const disposal = track(service.onDestroy())
    await to(100 + 2 * T - 1)

    expect(disposal.settled).toBe(false)

    await to(100 + 2 * T)

    expect(disposal).toEqual({ settled: true, value: undefined })
  })

  it('logs a release that fails at disposal, and releases the other locks', async () => {
    const { backend, service, log } = stalledService([])
    await service.acquire('a', { ttl: 1 * Minute })
    await service.acquire('b', { ttl: 1 * Minute })
    const release = backend.release.bind(backend)
    vi.spyOn(backend, 'release').mockImplementation(lease =>
      lease.key === 'a' ? Promise.reject(new Error('backend down')) : release(lease),
    )

    await service.onDestroy()

    expect(log.at('warn').map(r => [r.fields.operation, r.fields.key])).toEqual([['release', 'a']])
    expect(await replica(backend).tryAcquire('b')).toBeDefined()
  })

  it('waits at disposal for the renewal of a once window on the wire, for at most the backend timeout', async () => {
    const { backend, service, to } = stalledService(['extend'])
    const finish = Promise.withResolvers<void>()
    const running = service.once('k', () => finish.promise, { ttl: 300 * Millisecond, renew: true })
    await to(100)

    expect(backend.sent.extend).toBe(1)

    const disposal = track(service.onDestroy())
    await to(100 + T - 1)

    expect(disposal.settled).toBe(false)

    await to(100 + T)

    expect(disposal).toEqual({ settled: true, value: undefined })
    expect(backend.sent.release).toBe(0)

    finish.resolve()
    await running
  })

  it('waits at disposal for the extension that a lock its holder is releasing waits for', async () => {
    const { backend, service, to } = stalledService(['extend'])
    const held = await service.acquire('k', { ttl: 300 * Millisecond })
    await to(100)

    expect(backend.sent.extend).toBe(1)

    const releasing = track(held.release())
    const disposal = track(service.onDestroy())
    await to(100)

    expect(disposal.settled).toBe(false)

    backend.answer('extend')
    await to(100)

    expect(disposal).toEqual({ settled: true, value: undefined })
    expect(releasing).toEqual({ settled: true, value: true })
  })

  it('aborts the signals of every held lock at once, while the backend answers nothing', async () => {
    const { service, to } = stalledService(['extend', 'release'])
    const a = await service.acquire('a', { ttl: 300 * Millisecond })
    const b = await service.acquire('b', { ttl: 1 * Minute })
    await to(100)
    const disposal = service.onDestroy()

    expect([a, b].map(lock => (lock.signal.reason as DOMException | undefined)?.name)).toEqual([
      'AbortError',
      'AbortError',
    ])

    await to(100 + 2 * T)
    await disposal
  })

  it('grants nothing to a holder that asks again when its signal aborts', async () => {
    const { backend, service } = stalledService([])
    const held = await service.acquire('k', { ttl: 1 * Minute })
    let again: Promise<unknown> | undefined
    held.signal.addEventListener('abort', () => {
      again = service.tryAcquire('k')
    })
    await service.onDestroy()

    expect(again).toBeInstanceOf(Promise)
    expect(await again).toBeUndefined()
    expect(backend.sent.acquire).toBe(1)
  })

  it('still times out an attempt the backend never answers, and does not wait for it', async () => {
    const { service, to } = stalledService(['acquire'])
    const call = track(service.tryAcquire('k'))
    await to(0)
    const disposal = track(service.onDestroy())
    await to(1)

    expect(disposal.settled).toBe(true)

    await to(T)

    expect(call.error).toBeInstanceOf(ErrLockBackendTimeout)
  })

  it('answers a refused caller within one more timeout when the hand-back at shutdown stalls', async () => {
    const { backend, service, log, to } = stalledService(['acquire', 'release'])
    const call = track(service.acquire('k', { wait: 10 * Second }))
    await to(0)
    await service.onDestroy()
    await to(T - 1)
    backend.answer('acquire')
    await to(2 * T - 2)

    expect(call.settled).toBe(false)

    await to(2 * T - 1)

    expect((call.error as ErrLockNotAcquired).reason).toBe('shutdown')
    expect(log.at('warn').map(r => r.fields.operation)).toEqual(['release'])
  })

  it('tells the release listeners about each release disposal makes', async () => {
    const { backend, service, to } = stalledService(['release'])
    const released: string[] = []
    service.events.on('release', ctx => void released.push(ctx.key))
    await service.acquire('a', { ttl: 1 * Minute })
    await service.acquire('b', { ttl: 1 * Minute })
    const disposal = service.onDestroy()
    await to(1)

    expect(released).toEqual([])

    backend.answer('release')
    await disposal

    expect(released.toSorted()).toEqual(['a', 'b'])
  })

  it('leaves the window of a once action that does not renew, and tells it when its lease runs out', async () => {
    const { backend, service, to } = stalledService([])
    const started = Promise.withResolvers<Lock>()
    const finish = Promise.withResolvers<void>()
    const running = service.once(
      'k',
      async lock => {
        started.resolve(lock)
        await finish.promise
      },
      { ttl: 300 * Millisecond },
    )
    const lock = await started.promise
    await service.onDestroy()
    await to(299)

    expect(lock.signal.aborted).toBe(false)
    expect(await replica(backend).tryAcquire('k')).toBeUndefined()

    await to(300)

    expect((lock.signal.reason as ErrLockLost).reason).toBe('lapsed')

    finish.resolve()
    await running
  })

  it('applies an extend a once action makes after disposal, without renewing again', async () => {
    const { backend, service, to } = stalledService([])
    const started = Promise.withResolvers<Lock>()
    const finish = Promise.withResolvers<void>()
    const running = service.once(
      'k',
      async lock => {
        started.resolve(lock)
        await finish.promise
      },
      { ttl: 300 * Millisecond, renew: true },
    )
    const lock = await started.promise
    await service.onDestroy()

    expect(await lock.extend(600 * Millisecond)).toBe(true)

    await to(599)

    expect(lock.signal.aborted).toBe(false)
    expect(backend.sent.extend).toBe(1)

    await to(600)

    expect((lock.signal.reason as ErrLockLost).reason).toBe('lapsed')

    finish.resolve()
    await running
  })

  it.each([true, false])('gives the key back when a once action throws after disposal (renew: %s)', async renew => {
    const { backend, service } = stalledService([])
    const started = Promise.withResolvers<Lock>()
    const finish = Promise.withResolvers<void>()
    const running = track(
      service.once(
        'k',
        async lock => {
          started.resolve(lock)
          await finish.promise
        },
        { ttl: 1 * Minute, renew },
      ),
    )
    const lock = await started.promise
    await service.onDestroy()

    expect(lock.signal.aborted).toBe(false)

    const boom = new Error('boom')
    finish.reject(boom)
    await vi.advanceTimersByTimeAsync(0)

    expect(running.error).toBe(boom)
    expect(await replica(backend).tryAcquire('k')).toBeDefined()
  })
})

describe('on a ManualClock', () => {
  function manualService(backend?: DistLockBackend, clock = new ManualClock(0)) {
    const lockBackend = backend ?? new MemoryLockBackend({ clock })
    const service = new CaffeineDistLock(lockBackend, { ...DEFAULT_DIST_LOCK_OPTIONS, clock }, new RecordingLogger())
    close = () => service.onDestroy()

    return { clock, backend: lockBackend, service }
  }

  it.each(WAITING)(
    'asks the clock to keep the process alive in each pause of %s, and for no other timer',
    async method => {
      vi.spyOn(Math, 'random').mockReturnValue(0)
      const clock = new RefClock(0)
      const { service } = manualService(undefined, clock)
      const held = await service.tryAcquire('k')

      const waiting = track(ask(service, method))
      await clock.advance(0)
      expect(clock.refs).toEqual([100 * Millisecond])

      await clock.advance(100 * Millisecond)
      expect(clock.refs).toEqual([100 * Millisecond, 200 * Millisecond])

      await held!.release()
      await clock.advance(0)

      expect(waiting.settled).toBe(true)
      expect(waiting.error).toBeUndefined()
    },
  )

  it('does not ask the clock to keep the process alive while a lock is held, renewed, extended or released', async () => {
    const clock = new RefClock(0)
    const { service } = manualService(undefined, clock)

    await service.withLock('k', async lock => {
      await clock.advance(1 * Minute)
      expect(lock.lost).toBe(false)
      expect(await lock.extend()).toBe(true)
    })
    await service.once(
      'w',
      async lock => {
        await clock.advance(1 * Minute)
        expect(lock.lost).toBe(false)
      },
      { renew: true },
    )

    expect(clock.refs).toEqual([])
  })

  it('does not ask the clock to keep the process alive until a lease that does not renew runs out', async () => {
    const clock = new RefClock(0)
    const { service } = manualService(undefined, clock)
    const lock = await service.tryAcquire('k', { renew: false })

    await clock.advance(DEFAULT_DIST_LOCK_OPTIONS.ttl)

    expect(lock!.lost).toBe(true)
    expect(clock.refs).toEqual([])
  })

  it.each(['woken by a release', 'aborted by its signal', 'ended by disposal'])(
    'leaves nothing keeping the process alive once a pause is %s',
    async how => {
      const clock = new RefClock(0)
      const { service } = manualService(undefined, clock)
      const held = await service.tryAcquire('k')
      const abort = new AbortController()
      const waiting = track(service.acquire('k', { wait: 1 * Minute, retryDelay: 1 * Minute, signal: abort.signal }))
      await clock.advance(0)
      expect(clock.waiting.size).toBe(1)

      if (how === 'woken by a release') {
        await held!.release()
      } else if (how === 'aborted by its signal') {
        abort.abort()
      } else {
        await service.onDestroy()
      }
      await clock.advance(0)

      expect(waiting.settled).toBe(true)
      expect(clock.waiting.size).toBe(0)
    },
  )

  it('times a release the backend does not answer out on the clock', async () => {
    const clock = new ManualClock(0)
    const backend = new StalledBackend()
    answered.push(backend)
    const log = new RecordingLogger()
    const service = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, clock }, log)
    close = () => service.onDestroy()
    const lock = await service.acquire('k', { renew: false })
    backend.stalled.add('release')

    const reached = backend.nextCall('release')
    const released = track(lock.release())
    await reached

    await clock.advance(DEFAULT_DIST_LOCK_OPTIONS.backendTimeout - 1 * Millisecond)
    expect(released.settled).toBe(false)

    await clock.advance(1 * Millisecond)

    expect(released.settled).toBe(true)
    expect(log.at('warn').map(record => record.fields.err)).toEqual([expect.any(ErrLockBackendTimeout)])
  })

  it('times the hand-back of a refused grant out on the clock', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const gate = Promise.withResolvers<void>()
    const backend: DistLockBackend = {
      tryAcquire: async (key, ttl) => {
        const lease = await inner.tryAcquire(key, ttl)
        return lease === undefined ? undefined : { ...lease, fencingToken: 0 }
      },
      extend: (lease, ttl) => inner.extend(lease, ttl),
      release: async lease => {
        await gate.promise
        return inner.release(lease)
      },
    }
    const service = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, clock }, new RecordingLogger())
    close = async () => {
      gate.resolve()
      await service.onDestroy()
    }

    const got = track(service.tryAcquire('k'))

    await clock.advance(DEFAULT_DIST_LOCK_OPTIONS.backendTimeout - 1 * Millisecond)
    expect(got.settled).toBe(false)

    await clock.advance(1 * Millisecond)

    expect(got.error).toBeInstanceOf(ErrLockFencingToken)
    expect((got.error as ErrLockFencingToken).cause).toBeInstanceOf(ErrLockBackendTimeout)
  })

  it('keeps the options object it is given, getters included', async () => {
    const clock = new ManualClock(0)
    class Settings implements DistLockOptions {
      readonly wait = DEFAULT_DIST_LOCK_OPTIONS.wait
      readonly retryDelay = DEFAULT_DIST_LOCK_OPTIONS.retryDelay
      readonly retryJitter = DEFAULT_DIST_LOCK_OPTIONS.retryJitter
      readonly backendTimeout = DEFAULT_DIST_LOCK_OPTIONS.backendTimeout
      readonly clock = clock

      get ttl(): Duration {
        return 1 * Second
      }
    }
    const settings = new Settings()
    const service = new CaffeineDistLock(new MemoryLockBackend({ clock }), settings, new RecordingLogger())
    close = () => service.onDestroy()

    const lock = await service.acquire('k', { renew: false })
    await clock.advance(1 * Second)

    expect(service.options).toBe(settings)
    expect(lock.expiresAt).toBe(1000)
    expect(lock.lost).toBe(true)
  })

  it('aborts the signal of a lease that runs out on the clock, with no real time passing', async () => {
    const { clock, service } = manualService()
    const lock = await service.acquire('k', { ttl: 30 * Second, renew: false })

    await clock.advance(30 * Second - 1 * Millisecond)
    expect(lock.signal.aborted).toBe(false)

    await clock.advance(1 * Millisecond)

    expect(lock.signal.aborted).toBe(true)
    expect(lock.signal.reason).toBeInstanceOf(ErrLockLost)
    expect((lock.signal.reason as ErrLockLost).reason).toBe('lapsed')
  })

  it('keeps a renewing lease alive for as long as the clock moves', async () => {
    const { clock, backend, service } = manualService()
    const lock = await service.acquire('k', { ttl: 30 * Second })

    for (let i = 0; i < 9; i++) {
      await clock.advance(10 * Second)
    }

    expect(lock.lost).toBe(false)

    const replica = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, clock }, new RecordingLogger())
    expect(await replica.tryAcquire('k')).toBeUndefined()
    await replica.onDestroy()
  })

  it('gives up waiting for a held key once the wait passes on the clock', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { clock, service } = manualService()
    await service.tryAcquire('k', { ttl: 1 * Minute })

    const waiting = track(service.acquire('k', { wait: 5 * Second }))

    await clock.advance(5 * Second - 1 * Millisecond)
    expect(waiting.settled).toBe(false)

    await clock.advance(1 * Millisecond)

    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
  })

  it('expires a contended acquisition in one advance of its wait budget', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { clock, service } = manualService()
    await service.tryAcquire('k', { ttl: 1 * Minute })

    const waiting = track(service.acquire('k', { wait: 5 * Second }))
    await clock.advance(5 * Second)

    expect(waiting.error).toBeInstanceOf(ErrLockNotAcquired)
    expect(waiting.error).not.toBeInstanceOf(ErrLockBackendTimeout)
  })

  it('lets an acquisition the backend already answered settle before its backend timeout', async () => {
    const { clock, service } = manualService()

    const got = track(service.tryAcquire('k'))
    await clock.advance(DEFAULT_DIST_LOCK_OPTIONS.backendTimeout)

    expect(got.error).toBeUndefined()
    expect(got.value?.key).toBe('k')
  })

  it('times a backend call out on the clock', async () => {
    const backend = new StalledBackend()
    backend.stalled.add('acquire')
    answered.push(backend)
    const { clock, service } = manualService(backend)

    const reached = backend.nextCall('acquire')
    const got = track(service.tryAcquire('k'))
    await reached

    await clock.advance(DEFAULT_DIST_LOCK_OPTIONS.backendTimeout - 1 * Millisecond)
    expect(got.settled).toBe(false)

    await clock.advance(1 * Millisecond)

    expect(got.error).toBeInstanceOf(ErrLockBackendTimeout)
    expect(backend.signals[0]?.aborted).toBe(true)
  })

  it('times a renewal the backend does not answer out on the clock, and reports the lease lapsed at its deadline', async () => {
    const clock = new ManualClock(0)
    const inner = new MemoryLockBackend({ clock })
    const gate = Promise.withResolvers<void>()
    let extensions = 0
    const backend: DistLockBackend = {
      tryAcquire: (key, ttl) => inner.tryAcquire(key, ttl),
      extend: async (lease, ttl) => {
        extensions += 1
        await gate.promise
        return inner.extend(lease, ttl)
      },
      release: lease => inner.release(lease),
    }
    const log = new RecordingLogger()
    const service = new CaffeineDistLock(backend, { ...DEFAULT_DIST_LOCK_OPTIONS, clock }, log)
    close = async () => {
      gate.resolve()
      await service.onDestroy()
    }
    const timeouts = () => log.at('warn').filter(record => record.fields.err instanceof ErrLockBackendTimeout).length
    const timedOutAt = 10 * Second + DEFAULT_DIST_LOCK_OPTIONS.backendTimeout

    const lock = await service.acquire('k', { ttl: 30 * Second })

    await clock.advance(timedOutAt - 1 * Millisecond)
    expect(extensions).toBe(1)
    expect(timeouts()).toBe(0)

    await clock.advance(1 * Millisecond)
    expect(timeouts()).toBe(1)

    await clock.advance(30 * Second - timedOutAt - 1 * Millisecond)
    expect(lock.signal.aborted).toBe(false)

    await clock.advance(1 * Millisecond)

    expect(lock.signal.aborted).toBe(true)
    expect((lock.signal.reason as ErrLockLost).reason).toBe('lapsed')
  })
})
