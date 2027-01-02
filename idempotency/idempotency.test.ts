import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { Millisecond, Second, type Duration } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ErrIdempotencyInFlight, ErrIdempotencyStore, ErrIdempotentOperationFailed } from './errors.js'
import { IdempotencyService, IIdempotencyService, type IdempotentExecution } from './idempotency.js'
import { MAX_TIMER_DELAY } from './options.js'
import type {
  IdempotencyAcquireResult,
  IdempotencyClaim,
  IdempotencyCompleteOptions,
  IdempotencyLease,
  IdempotencyStore,
  IdempotencyStoreCallOptions,
} from './store.js'
import { MemoryIdempotencyStore } from './store/memory/memory.js'

type Method = 'acquire' | 'extend' | 'complete' | 'release'
type Fault = 'reject' | 'hang' | 'false'

/** A memory store that counts calls, records writes, and makes a named method misbehave for the next `n` calls. */
class FlakyStore implements IdempotencyStore {
  readonly calls: Record<Method, number> = { acquire: 0, extend: 0, complete: 0, release: 0 }
  readonly written: { outcome: Uint8Array; ttl: Duration }[] = []
  readonly inner = new MemoryIdempotencyStore()
  readonly #faults = new Map<Method, { fault: Fault; left: number }>()
  readonly #held = new Map<Method, Promise<void>>()

  /** Makes the next call of `method` wait until the returned function is called, then go through. */
  hold(method: Method): () => void {
    let release!: () => void
    this.#held.set(
      method,
      new Promise<void>(resolve => {
        release = resolve
      }),
    )
    return release
  }

  fault(method: Method, fault: Fault, times = Number.POSITIVE_INFINITY): this {
    this.#faults.set(method, { fault, left: times })
    return this
  }

  heal(method: Method): void {
    this.#faults.delete(method)
  }

  acquire(claim: IdempotencyClaim, options?: IdempotencyStoreCallOptions): Promise<IdempotencyAcquireResult> {
    return this.#run('acquire', () => this.inner.acquire(claim, options))
  }

  extend(lease: IdempotencyLease, lockTTL: Duration, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    return this.#run('extend', () => this.inner.extend(lease, lockTTL, options))
  }

  complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: Duration,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean> {
    return this.#run('complete', async () => {
      const done = await this.inner.complete(lease, outcome, ttl, options)
      if (done) {
        this.written.push({ outcome, ttl })
      }

      return done
    })
  }

  release(lease: IdempotencyLease, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    return this.#run('release', () => this.inner.release(lease, options))
  }

  #run<R>(method: Method, call: () => Promise<R>): Promise<R> {
    this.calls[method]++
    const held = this.#held.get(method)
    if (held !== undefined) {
      this.#held.delete(method)
      return held.then(() => this.#run(method, call)).finally(() => this.calls[method]--)
    }

    const fault = this.#faults.get(method)
    if (fault === undefined || fault.left <= 0) {
      return call()
    }

    fault.left--
    switch (fault.fault) {
      case 'reject':
        return Promise.reject(new Error(`${method} is down`))
      case 'hang':
        return new Promise<R>(() => {})
      default:
        return Promise.resolve(false as R)
    }
  }
}

interface StagedTransaction {
  commit(): Promise<void>
  rollback(): void
}

/**
 * A memory store with transactions: `complete` given one answers whether the lease is the owner's right now and
 * stages the write on it; `commit()` applies the staged writes through the memory store, and `rollback()` drops them.
 */
class StagingStore implements IdempotencyStore {
  readonly inner = new MemoryIdempotencyStore()
  readonly #staged = new Map<StagedTransaction, (() => Promise<boolean>)[]>()

  begin(): StagedTransaction {
    const tx: StagedTransaction = {
      commit: async () => {
        for (const write of this.#staged.get(tx) ?? []) {
          await write()
        }

        this.#staged.delete(tx)
      },
      rollback: () => {
        this.#staged.delete(tx)
      },
    }
    this.#staged.set(tx, [])
    return tx
  }

  acquire(claim: IdempotencyClaim, options?: IdempotencyStoreCallOptions): Promise<IdempotencyAcquireResult> {
    return this.inner.acquire(claim, options)
  }

  extend(lease: IdempotencyLease, lockTTL: Duration, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    return this.inner.extend(lease, lockTTL, options)
  }

  async complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: Duration,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean> {
    const tx = options?.transaction as StagedTransaction | undefined
    if (tx === undefined) {
      return this.inner.complete(lease, outcome, ttl)
    }

    // Whether the lease is the owner's right now; an extend by the owner changes nothing else that is observed.
    const held = await this.inner.extend(lease, 3 * Second)
    if (held) {
      this.#staged.get(tx)!.push(() => this.inner.complete(lease, outcome, ttl))
    }

    return held
  }

  release(lease: IdempotencyLease, options?: IdempotencyStoreCallOptions): Promise<boolean> {
    return this.inner.release(lease, options)
  }
}

/** A memory store whose first `complete` writes and never answers, as a query already sent when storeTimeout cut it. */
class SilentStore extends MemoryIdempotencyStore {
  #silent = true

  override async complete(
    lease: IdempotencyLease,
    outcome: Uint8Array,
    ttl: Duration,
    options?: IdempotencyCompleteOptions,
  ): Promise<boolean> {
    const done = await super.complete(lease, outcome, ttl, options)
    if (!this.#silent) {
      return done
    }

    this.#silent = false
    return new Promise<boolean>(() => {})
  }
}

type Deferrable = 'acquire' | 'complete'

/** A memory store whose deferred methods act, and answer, only when the test opens them, whatever the signal says. */
class DeferredStore extends MemoryIdempotencyStore {
  readonly deferred = new Set<Deferrable>()
  readonly waiting: Record<Deferrable, (() => void)[]> = { acquire: [], complete: [] }
  releases = 0
  failRelease = false

  override acquire(claim: IdempotencyClaim): Promise<IdempotencyAcquireResult> {
    return this.#defer('acquire', () => super.acquire(claim))
  }

  override complete(lease: IdempotencyLease, outcome: Uint8Array, ttl: Duration): Promise<boolean> {
    return this.#defer('complete', () => super.complete(lease, outcome, ttl))
  }

  override release(lease: IdempotencyLease): Promise<boolean> {
    this.releases++
    return this.failRelease ? Promise.reject(new Error('release is down')) : super.release(lease)
  }

  #defer<R>(method: Deferrable, act: () => Promise<R>): Promise<R> {
    if (!this.deferred.has(method)) {
      return act()
    }

    return new Promise<R>(resolve => {
      this.waiting[method].push(() => resolve(act()))
    })
  }
}

function latch(): { promise: Promise<void>; open(): void } {
  let open!: () => void
  const promise = new Promise<void>(resolve => {
    open = resolve
  })
  return { promise, open }
}

async function caught(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise
  } catch (error) {
    return error as Error & { code?: string }
  }

  throw new Error('expected a rejection')
}

const lockTTL = 3 * Second
const options = { lockTTL, storeTimeout: 900 * Millisecond, maxLockHold: 30 * Second, retryAfter: 2 * Second }

let store: FlakyStore
let service: IdempotencyService

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  store = new FlakyStore()
  service = new IdempotencyService(store, options)
})

afterEach(async () => {
  service.onDestroy()
  await vi.runOnlyPendingTimersAsync()
  vi.useRealTimers()
})

/** A `run` whose function is held until `release()`, so a duplicate finds it in flight. */
async function held(
  key: string,
  value: unknown = 'held',
  runOptions: Parameters<IdempotencyService['run']>[2] = {},
): Promise<{
  release(): void
  result: Promise<unknown>
  execution: IdempotentExecution
}> {
  const started = latch()
  const gate = latch()
  let execution!: IdempotentExecution
  const result = service.run(
    key,
    async e => {
      execution = e
      started.open()
      await gate.promise
      return value
    },
    runOptions,
  )
  await started.promise
  return { release: gate.open, result, execution }
}

/** Runs `k1` on `silent` until its completion is cut at storeTimeout, the store having written it without answering. */
async function cutCompletion(
  silent: SilentStore,
  { maxLockHold = options.maxLockHold, destroy = false }: { maxLockHold?: Duration; destroy?: boolean } = {},
): Promise<{
  execution: IdempotentExecution
  events: { completed: number; lost: number }
  result: { value: string; replayed: boolean }
}> {
  service = new IdempotencyService(silent, { ...options, maxLockHold })
  const events = { completed: 0, lost: 0 }
  service.events.on('completed', () => void events.completed++)
  service.events.on('lease-lost', () => void events.lost++)
  let execution!: IdempotentExecution
  const running = service.run<string>('k1', async e => {
    execution = e
    if (destroy) {
      service.onDestroy()
    }
    return 'v'
  })
  await vi.advanceTimersByTimeAsync(options.storeTimeout)
  return { execution, events, result: await running }
}

describe('IdempotencyService.run', () => {
  it('replays the first value to a duplicate without running the function again', async () => {
    const fn = vi.fn(async () => ({ receipt: 'r-1' }))

    expect(await service.run('k1', fn)).toEqual({ value: { receipt: 'r-1' }, replayed: false })
    expect(await service.run('k1', fn)).toEqual({ value: { receipt: 'r-1' }, replayed: true })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('refuses a duplicate while the first call runs, carrying the configured retryAfter', async () => {
    const first = await held('k1')

    const error = await caught(service.run('k1', async () => 'second'))

    expect(error).toBeInstanceOf(ErrIdempotencyInFlight)
    expect(error.code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    expect((error as ErrIdempotencyInFlight).retryAfter).toBe(2 * Second)
    first.release()
    await first.result
  })

  it('refuses a key reused with another fingerprint, while in flight and once completed', async () => {
    const first = await held('k1', 'held', { fingerprint: { amount: 10 } })

    expect((await caught(service.run('k1', async () => 1, { fingerprint: { amount: 20 } }))).code).toBe(
      'ERR_IDEMPOTENCY_KEY_REUSED',
    )
    first.release()
    await first.result
    expect((await caught(service.run('k1', async () => 1, { fingerprint: { amount: 20 } }))).code).toBe(
      'ERR_IDEMPOTENCY_KEY_REUSED',
    )
  })

  // A record made without a fingerprint verified nothing about its input: a call that brings one, or a record that has
  // one met by a call without, is not known to be the same call, so it is refused rather than replayed.
  for (const [label, first, second] of [
    ['made with a fingerprint to one made without', { amount: 10 }, undefined],
    ['made without a fingerprint to one made with', undefined, { amount: 10 }],
  ] as const) {
    it(`refuses a call ${label}`, async () => {
      const fn = vi.fn(async () => 'v')

      await service.run('k1', fn, { fingerprint: first })

      expect((await caught(service.run('k1', fn, { fingerprint: second }))).code).toBe('ERR_IDEMPOTENCY_KEY_REUSED')
      expect(fn).toHaveBeenCalledTimes(1)
    })
  }

  it('replays a call made without a fingerprint to one made without', async () => {
    const fn = vi.fn(async () => 'v')

    await service.run('k1', fn)

    expect(await service.run('k1', fn)).toEqual({ value: 'v', replayed: true })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('keeps scopes apart, part by part', async () => {
    const fn = vi.fn(async () => 'v')

    await service.run('k1', fn, { scope: 'tenant-a' })
    await service.run('k1', fn, { scope: 'tenant-b' })
    await service.run('k2', fn, { scope: ['a', 'bc'] })
    await service.run('k2', fn, { scope: ['ab', 'c'] })

    expect(fn).toHaveBeenCalledTimes(4)
  })

  // Every value JSON writes alike put every caller in one scope: one tenant's call replayed another's outcome.
  for (const [label, scope, what] of [
    ['a Promise', () => Promise.resolve('tenant-a'), 'scope part 0 is a Promise, not a string'],
    ['a list that holds a Promise', () => ['a', Promise.resolve('b')], 'scope part 1 is a Promise, not a string'],
    ['a list that holds undefined', () => [undefined], 'scope part 0 is undefined, not a string'],
    ['a list with a hole', () => new Array<unknown>(1), 'scope part 0 is undefined, not a string'],
    ['a list that holds a number', () => [1], 'scope part 0 is a number, not a string'],
    ['null', () => null, 'scope part 0 is null, not a string'],
  ] as const) {
    it(`refuses ${label} as the scope, without running`, async () => {
      const fn = vi.fn(async () => 'v')

      const refused = (await caught(service.run('k1', fn, { scope: scope() as unknown as string }))) as Error & {
        code?: string
      }

      expect(refused.code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
      expect(refused.message.split('\n')[0]).toBe(`Cannot scope the idempotency key: ${what}`)
      expect(fn).toHaveBeenCalledTimes(0)
    })
  }

  // Read again after its check, a value that changed put the call in a scope nothing had checked.
  for (const [label, scopeOf] of [
    [
      'the scope',
      (next: () => string) => ({
        get scope() {
          return next()
        },
      }),
    ],
    [
      'a part of the scope',
      (next: () => string) => ({ scope: Object.defineProperty(['x'], 0, { get: next }) as string[] }),
    ],
  ] as const) {
    it(`reads ${label} once, so the scope it checked is the scope it uses`, async () => {
      let reads = 0
      const fn = vi.fn(async () => 'v')

      await service.run(
        'k1',
        fn,
        scopeOf(() => `tenant-${++reads}`),
      )

      expect(reads).toBe(1)
      expect(await service.run('k1', fn, { scope: 'tenant-1' })).toEqual({ value: 'v', replayed: true })
    })
  }

  it('stores a failure and rejects its duplicate with what the first call threw', async () => {
    const failure = Object.assign(new Error('card declined'), { code: 'CARD_DECLINED' })
    const fn = vi.fn(async () => {
      throw failure
    })

    expect(await caught(service.run('k1', fn))).toBe(failure)
    const duplicate = await caught(service.run('k1', fn))

    expect(duplicate).toBeInstanceOf(ErrIdempotentOperationFailed)
    expect(duplicate.code).toBe('ERR_IDEMPOTENT_OPERATION_FAILED')
    expect((duplicate as ErrIdempotentOperationFailed).failure).toEqual({
      name: 'Error',
      message: 'card declined',
      code: 'CARD_DECLINED',
    })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('runs a failed call again when storeIf keeps failures out', async () => {
    const fn = vi.fn(async () => {
      throw new Error('flaky')
    })

    await caught(service.run('k1', fn, { storeIf: error => error === undefined }))
    await caught(service.run('k1', fn, { storeIf: error => error === undefined }))

    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('hands storeIf the described failure, or the value the call resolved', async () => {
    const calls: unknown[] = []
    const storeIf = (...args: unknown[]): boolean => {
      calls.push(args)
      return true
    }

    await service.run('k1', async () => 'ok', { storeIf })
    await caught(
      service.run(
        'k2',
        async () => {
          throw Object.assign(new Error('nope'), { code: 'E_NOPE' })
        },
        { storeIf },
      ),
    )

    expect(calls).toEqual([
      [undefined, 'ok'],
      [{ name: 'Error', message: 'nope', code: 'E_NOPE' }, undefined],
    ])
  })

  it('runs a successful call again when storeIf answers false', async () => {
    const fn = vi.fn(async () => 'v')

    await service.run('k1', fn, { storeIf: () => false })
    await service.run('k1', fn, { storeIf: () => false })

    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('refuses a duplicate of a call whose value was too large to store, without running it again', async () => {
    const small = new IdempotencyService(store, { ...options, maxOutcomeSize: 16 })
    const fn = vi.fn(async () => 'x'.repeat(64))

    expect((await small.run('k1', fn)).value).toBe('x'.repeat(64))
    expect((await caught(small.run('k1', fn))).code).toBe('ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('refuses a duplicate of a call whose value cannot be encoded, without running it again', async () => {
    const value = { callback: () => 1 }
    const fn = vi.fn(async () => value)

    expect((await service.run('k1', fn)).value).toBe(value)
    expect((await caught(service.run('k1', fn))).code).toBe('ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  // The work ran: whatever fails while the record is built must still settle it, or the key is locked until
  // maxLockHold and then runs again.
  it('refuses a duplicate of a call whose codec threw something other than a TypeError, without running it again', async () => {
    const codec = {
      encode: (): Uint8Array => {
        throw new RangeError('Maximum call stack size exceeded')
      },
      decode: (): string => 'never',
    }
    const fn = vi.fn(async () => 'v')

    expect((await service.run('k1', fn, { codec })).value).toBe('v')
    expect((await caught(service.run('k1', fn, { codec }))).code).toBe('ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  // A logger that cannot format the error it is handed must not keep the record from being settled.
  it('refuses a duplicate of a call whose codec failure the logger cannot format, without running it again', async () => {
    const hostile = new Error('cannot encode')
    Object.defineProperty(hostile, 'stack', {
      get(): string {
        throw new Error('no stack')
      },
    })
    const logger: Logger = {
      ...newNoopLogger(),
      warn: ((record: { err?: Error }) => {
        void record.err?.stack
      }) as Logger['warn'],
    }
    const strict = new IdempotencyService(store, options, { logger })
    const codec = {
      encode: (): Uint8Array => {
        throw hostile
      },
      decode: (): string => 'never',
    }
    const fn = vi.fn(async () => 'v')

    expect((await strict.run('k1', fn, { codec })).value).toBe('v')
    expect((await caught(strict.run('k1', fn, { codec }))).code).toBe('ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE')
    expect(fn).toHaveBeenCalledTimes(1)
    strict.onDestroy()
  })

  for (const [label, fn] of [
    ['returned', async () => 'v'],
    [
      'threw',
      async () => {
        throw new Error('declined')
      },
    ],
  ] as const) {
    it(`refuses a duplicate of a call that ${label} when storeIf throws, without running it again`, async () => {
      const work = vi.fn(fn)
      const storeIf = (): boolean => {
        throw new Error('storeIf is broken')
      }

      await service.run('k1', work, { storeIf }).catch(() => undefined)

      expect((await caught(service.run('k1', work, { storeIf }))).code).toBe('ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE')
      expect(work).toHaveBeenCalledTimes(1)
    })
  }

  it('refuses a duplicate of a call that threw a value with no string form, without running it again', async () => {
    const thrown: unknown = Object.create(null)
    const fn = vi.fn(async () => {
      throw thrown
    })

    expect(await service.run('k1', fn).catch((error: unknown) => error)).toBe(thrown)
    expect((await caught(service.run('k1', fn))).code).toBe('ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('refuses a duplicate of a call whose failure was too large to store, without running it again', async () => {
    const small = new IdempotencyService(store, { ...options, maxOutcomeSize: 64 })
    const failure = new Error('x'.repeat(1024))
    const fn = vi.fn(async () => {
      throw failure
    })

    expect(await caught(small.run('k1', fn))).toBe(failure)
    expect((await caught(small.run('k1', fn))).code).toBe('ERR_IDEMPOTENCY_OUTCOME_UNAVAILABLE')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('keeps renewing the lease while a slow completion is out', async () => {
    const releaseComplete = store.hold('complete')
    const first = await held('k1', 'v')
    await vi.advanceTimersByTimeAsync(lockTTL / 3 - 100 * Millisecond)
    first.release()
    await vi.advanceTimersByTimeAsync(0)
    const renewed = store.calls.extend

    await vi.advanceTimersByTimeAsync(100 * Millisecond)

    expect(store.calls.extend).toBe(renewed + 1)
    releaseComplete()
    await first.result
    expect(await service.run('k1', async () => 'second')).toEqual({ value: 'v', replayed: true })
  })

  it('keeps the lease renewed while the function runs past lockTTL', async () => {
    const first = await held('k1')

    await vi.advanceTimersByTimeAsync(3 * lockTTL)

    expect((await caught(service.run('k1', async () => 'second'))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    first.release()
    await first.result
  })

  it('aborts the signal and refuses the completion when the lease is found taken over', async () => {
    const lost = vi.fn()
    service.events.on('lease-lost', lost)
    store.fault('extend', 'false')
    const first = await held('k1')

    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    expect(first.execution.signal.aborted).toBe(true)
    expect((first.execution.signal.reason as { code?: string }).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(lost).toHaveBeenCalledTimes(1)
    expect(lost.mock.calls[0]![0].phase).toBe('extend')
    expect((await caught(first.execution.complete('v'))).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    first.release()
    // The work ran, and its outcome is not what the key holds: the caller must reconcile, not take it as stored.
    expect((await caught(first.result)).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
  })

  it('lets the lease lapse after maxLockHold, so a later call takes the key over', async () => {
    const first = await held('k1')

    await vi.advanceTimersByTimeAsync(options.maxLockHold)
    expect(first.execution.signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(lockTTL)

    const fn = vi.fn(async () => 'second')
    expect(await service.run('k1', fn)).toEqual({ value: 'second', replayed: false })
    expect(fn).toHaveBeenCalledTimes(1)
    first.release()
    // Two callers, two outcomes for one key: the one whose lease was taken over is told so, never handed success.
    expect((await caught(first.result)).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(await service.run('k1', fn)).toEqual({ value: 'second', replayed: true })
  })

  // Released rather than stored, the old owner's call still returned its value as though the key were its own.
  it('rejects a call whose key was taken over even when storeIf releases the key', async () => {
    const first = await held('k1', 'v', { storeIf: () => false })

    await vi.advanceTimersByTimeAsync(options.maxLockHold)
    await vi.advanceTimersByTimeAsync(lockTTL)
    expect(await service.run('k1', async () => 'second')).toEqual({ value: 'second', replayed: false })
    first.release()

    expect((await caught(first.result)).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(await service.run('k1', async () => 'third')).toEqual({ value: 'second', replayed: true })
  })

  // A heartbeat every lockTTL / 3 would first notice a short maxLockHold long after it passed.
  it('aborts the signal at maxLockHold, not at the next heartbeat', async () => {
    service.onDestroy()
    service = new IdempotencyService(store, { ...options, lockTTL: 30 * Second, maxLockHold: 1 * Second })
    const first = await held('k1')

    await vi.advanceTimersByTimeAsync(999 * Millisecond)
    expect(first.execution.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)

    expect(first.execution.signal.aborted).toBe(true)
    first.release()
    await first.result
  })

  // Shutdown called it lost while a retry of the completion was still out, and ignored the retry once it landed.
  it('settles a pending completion whose retry lands after shutdown', async () => {
    store.fault('complete', 'reject', 1)
    let execution!: IdempotentExecution
    await service.run('k1', async e => {
      execution = e
      return 'v'
    })
    expect(execution.state).toBe('pending')
    const release = store.hold('complete')
    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    service.onDestroy()
    release()
    await vi.advanceTimersByTimeAsync(0)

    expect(execution.state).toBe('settled')
    expect(store.written).toHaveLength(1)
  })

  // Left to a retry that then failed, with no heartbeat left to retry again, the execution stayed pending for good.
  it('ends a pending completion whose retry fails after shutdown', async () => {
    store.fault('complete', 'reject', 1)
    let execution!: IdempotentExecution
    await service.run('k1', async e => {
      execution = e
      return 'v'
    })
    const release = store.hold('complete')
    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    service.onDestroy()
    store.fault('complete', 'reject', 1)
    release()
    await vi.advanceTimersByTimeAsync(options.storeTimeout)

    expect(execution.state).toBe('lost')
  })

  // Nothing would ever end it: the execution would report pending for good while its key became claimable.
  it('ends a pending completion on shutdown', async () => {
    store.fault('complete', 'reject')
    let execution!: IdempotentExecution
    await service.run('k1', async e => {
      execution = e
      return 'v'
    })
    expect(execution.state).toBe('pending')

    service.onDestroy()
    await vi.advanceTimersByTimeAsync(options.storeTimeout)

    expect(execution.state).toBe('lost')
  })

  it('still stores the value of a call past maxLockHold when nobody took its key over', async () => {
    const first = await held('k1', 'late')

    await vi.advanceTimersByTimeAsync(options.maxLockHold + lockTTL)
    first.release()
    await first.result

    expect(await service.run('k1', async () => 'second')).toEqual({ value: 'late', replayed: true })
  })

  it('fails the call, without running it, when the store rejects the claim', async () => {
    store.fault('acquire', 'reject')
    const fn = vi.fn(async () => 'v')

    const error = await caught(service.run('k1', fn))

    expect(error).toBeInstanceOf(ErrIdempotencyStore)
    expect(error.code).toBe('ERR_IDEMPOTENCY_STORE')
    expect((error as ErrIdempotencyStore).timedOut).toBe(false)
    expect(fn).not.toHaveBeenCalled()
  })

  it('fails the call, without running it, when the store does not answer the claim within storeTimeout', async () => {
    store.fault('acquire', 'hang')
    const fn = vi.fn(async () => 'v')

    const pending = caught(service.run('k1', fn))
    await vi.advanceTimersByTimeAsync(options.storeTimeout)
    const error = await pending

    expect(error.code).toBe('ERR_IDEMPOTENCY_STORE')
    expect((error as ErrIdempotencyStore).timedOut).toBe(true)
    expect(fn).not.toHaveBeenCalled()
  })

  // A claim cut at storeTimeout can still be taken by the store afterwards, as a query already sent does: nobody
  // would hold that lease.
  it('hands back a lease the store took after the claim timed out, so a retry runs at once', async () => {
    class InFlightStore extends MemoryIdempotencyStore {
      gate: Promise<void> | undefined

      override async acquire(
        claim: IdempotencyClaim,
        acquireOptions?: IdempotencyStoreCallOptions,
      ): Promise<IdempotencyAcquireResult> {
        if (acquireOptions?.signal?.aborted === true) {
          throw acquireOptions.signal.reason
        }

        const gate = this.gate
        this.gate = undefined
        await gate
        // Already sent: the signal no longer stops it.
        return super.acquire(claim)
      }
    }
    const inFlight = new InFlightStore()
    const acquired = latch()
    inFlight.gate = acquired.promise
    service = new IdempotencyService(inFlight, options)
    const releaseAcquire = acquired.open
    const fn = vi.fn(async () => 'v')

    const first = caught(service.run('k1', fn))
    await vi.advanceTimersByTimeAsync(options.storeTimeout)
    const error = await first
    releaseAcquire()
    await vi.advanceTimersByTimeAsync(0)

    expect(error.code).toBe('ERR_IDEMPOTENCY_STORE')
    expect((error as ErrIdempotencyStore).timedOut).toBe(true)
    expect(await service.run('k1', fn)).toEqual({ value: 'v', replayed: false })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  // A completion cut at storeTimeout can still be taken by the store: the record is complete, and the execution must say
  // so rather than report its lease lost.
  it('settles a completion the store took without answering, on the next heartbeat', async () => {
    const { execution, events } = await cutCompletion(new SilentStore())
    expect(execution.state).toBe('pending')

    await vi.advanceTimersByTimeAsync(lockTTL / 3 - options.storeTimeout)

    expect(execution.state).toBe('settled')
    expect(execution.signal.aborted).toBe(false)
    expect(events).toEqual({ completed: 1, lost: 0 })
    expect(await service.run('k1', async () => 'again')).toEqual({ value: 'v', replayed: true })
  })

  // No heartbeat is left to retry: one last write finds what the cut one stored.
  for (const ended of ['destroyed', 'past maxLockHold'] as const) {
    it(`settles a completion the store took without answering, once the heartbeat ended: ${ended}`, async () => {
      const { execution, events, result } = await cutCompletion(new SilentStore(), {
        maxLockHold: ended === 'past maxLockHold' ? options.storeTimeout + 50 * Millisecond : options.maxLockHold,
        destroy: ended === 'destroyed',
      })
      await vi.advanceTimersByTimeAsync(50 * Millisecond)

      expect(result).toEqual({ value: 'v', replayed: false })
      expect(execution.state).toBe('settled')
      expect(events).toEqual({ completed: 1, lost: 0 })
    })
  }

  // Nobody can tell whether the outcome is the key's: the call must not resolve as though it were.
  it('rejects the call when its completion and the last write both fail once the heartbeat ended', async () => {
    const lost = vi.fn()
    service.events.on('lease-lost', lost)
    store.fault('complete', 'reject')

    const error = await caught(
      service.run('k1', async () => {
        service.onDestroy()
        return 'v'
      }),
    )

    expect(error.code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(lost).toHaveBeenCalledTimes(1)
    expect(store.calls.complete).toBe(2)
  })

  it('retries a completion the store refused on each heartbeat until it lands', async () => {
    const completed = vi.fn()
    service.events.on('completed', completed)
    store.fault('complete', 'reject', 2)
    const fn = vi.fn(async () => 'v')

    expect(await service.run('k1', fn)).toEqual({ value: 'v', replayed: false })
    expect((await caught(service.run('k1', fn))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    await vi.advanceTimersByTimeAsync((2 * lockTTL) / 3)

    expect(await service.run('k1', fn)).toEqual({ value: 'v', replayed: true })
    expect(fn).toHaveBeenCalledTimes(1)
    expect(completed).toHaveBeenCalledTimes(1)
  })

  // A completion that fails while a heartbeat's extend is still out must still be retried by the next heartbeat.
  it('retries a completion that failed while a heartbeat was renewing the lease', async () => {
    const releaseExtend = store.hold('extend')
    store.fault('complete', 'reject', 1)
    const first = await held('k1', 'v')

    await vi.advanceTimersByTimeAsync(lockTTL / 3)
    first.release()
    await first.result
    expect(first.execution.state).toBe('pending')
    releaseExtend()
    await vi.advanceTimersByTimeAsync((2 * lockTTL) / 3)

    expect(first.execution.state).toBe('settled')
    expect(await service.run('k1', async () => 'second')).toEqual({ value: 'v', replayed: true })
  })

  // A retried write must not hold the next renewal back: a beat waiting on it would add a storeTimeout to the gap.
  it('keeps renewing the lease of a pending completion on time while its retried write is out', async () => {
    store.fault('complete', 'reject', 1)
    await service.run('k1', async () => 'v')
    const releaseRetry = store.hold('complete')
    await vi.advanceTimersByTimeAsync(lockTTL / 3)
    const renewed = store.calls.extend

    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    expect(store.calls.extend).toBe(renewed + 1)
    releaseRetry()
    await vi.advanceTimersByTimeAsync(lockTTL / 3)
    expect(await service.run('k1', async () => 'second')).toEqual({ value: 'v', replayed: true })
  })

  it('keeps the lease of a pending completion renewed', async () => {
    store.fault('complete', 'reject')

    await service.run('k1', async () => 'v')
    await vi.advanceTimersByTimeAsync(2 * lockTTL)

    expect((await caught(service.run('k1', async () => 'second'))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
  })

  // The renewal of a pending completion is not what decides it: the retry runs on the same beat.
  it('reports a renewal of a pending completion the store rejects, and still retries the completion on that beat', async () => {
    const storeErrors: string[] = []
    service.events.on('store-error', e => void storeErrors.push(e.operation))
    store.fault('complete', 'reject', 1)
    let execution!: IdempotentExecution
    await service.run('k1', async e => {
      execution = e
      return 'v'
    })
    expect(execution.state).toBe('pending')
    store.fault('extend', 'reject', 1)

    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    expect(storeErrors).toEqual(['complete', 'extend'])
    expect(execution.state).toBe('settled')
    expect(store.written).toHaveLength(1)
  })

  // The shutdown's write landed while a renewal was out: the renewal's answer is about a lease that was settled.
  it('leaves a pending completion settled by the last write alone when a renewal answers afterwards', async () => {
    const events = { completed: 0, lost: 0 }
    service.events.on('completed', () => void events.completed++)
    service.events.on('lease-lost', () => void events.lost++)
    store.fault('complete', 'reject', 1)
    let execution!: IdempotentExecution
    await service.run('k1', async e => {
      execution = e
      return 'v'
    })
    const releaseExtend = store.hold('extend')
    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    service.onDestroy()
    await vi.advanceTimersByTimeAsync(0)
    expect(execution.state).toBe('settled')
    releaseExtend()
    await vi.advanceTimersByTimeAsync(0)

    expect(execution.state).toBe('settled')
    expect(events).toEqual({ completed: 1, lost: 0 })
    expect(store.written).toHaveLength(1)
  })

  // The last write of a shutdown is already out when a renewal answers: sending another beside it would write twice.
  it('sends no second retry of a pending completion when a renewal answers while the shutdown retry is out', async () => {
    store.fault('complete', 'reject', 1)
    let execution!: IdempotentExecution
    await service.run('k1', async e => {
      execution = e
      return 'v'
    })
    const releaseExtend = store.hold('extend')
    await vi.advanceTimersByTimeAsync(lockTTL / 3)
    const releaseComplete = store.hold('complete')
    service.onDestroy()

    releaseExtend()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.written).toHaveLength(0)
    expect(execution.state).toBe('pending')
    releaseComplete()
    await vi.advanceTimersByTimeAsync(0)

    expect(execution.state).toBe('settled')
    expect(store.written).toHaveLength(1)
  })

  it('gives the key up after maxLockHold when the completion never lands', async () => {
    const lost = vi.fn()
    service.events.on('lease-lost', lost)
    store.fault('complete', 'reject')
    const fn = vi.fn(async () => 'v')

    await service.run('k1', fn)
    await vi.advanceTimersByTimeAsync(options.maxLockHold + lockTTL)
    await service.run('k1', fn)

    expect(fn).toHaveBeenCalledTimes(2)
    expect(lost.mock.calls.map(([event]) => event.phase)).toEqual(['complete'])
  })

  for (const [label, key] of [
    ['an empty key', ''],
    ['a key of 256 characters', 'k'.repeat(256)],
    ['a key with a line break', 'a\nb'],
    ['a key outside ASCII', 'café'],
    ['a number', 42],
  ] as const) {
    it(`refuses ${label} before any store call`, async () => {
      expect((await caught(service.run(key as string, async () => 'v'))).code).toBe('ERR_IDEMPOTENCY_KEY_INVALID')
      expect(store.calls.acquire).toBe(0)
    })
  }

  // A codec changed between deploys cannot read what the one before wrote: the record is unreadable, not a raw error.
  it('refuses to replay a record the configured codec cannot decode, with the decode error as its cause', async () => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const v1 = {
      encode: (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value)),
      decode: (bytes: Uint8Array): unknown => JSON.parse(decoder.decode(bytes)),
    }
    const v2 = {
      encode: (value: unknown): Uint8Array => encoder.encode(`v2:${JSON.stringify(value)}`),
      decode: (bytes: Uint8Array): unknown => {
        const text = decoder.decode(bytes)
        if (!text.startsWith('v2:')) {
          throw new SyntaxError('not a v2 record')
        }

        return JSON.parse(text.slice(3))
      },
    }
    const replayed = vi.fn()
    service.events.on('replayed', replayed)
    const fn = vi.fn(async () => ({ id: 1 }))

    await service.run('k1', fn, { codec: v1 })
    const error = await caught(service.run('k1', fn, { codec: v2 }))

    expect(error.code).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
    expect(error.cause).toBeInstanceOf(SyntaxError)
    expect(replayed).toHaveBeenCalledTimes(0)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  for (const [label, bad] of [
    ['ttl 0', { ttl: 0 }],
    ['lockTTL -1', { lockTTL: -1 }],
    ['storeTimeout equal to lockTTL', { lockTTL: 2 * Second, storeTimeout: 2 * Second }],
    ['storeTimeout of a third of lockTTL', { lockTTL: 3 * Second, storeTimeout: 1 * Second }],
    ['maxOutcomeSize 0', { maxOutcomeSize: 0 }],
  ] as const) {
    it(`refuses ${label} on the constructor`, () => {
      let error: (Error & { code?: string }) | undefined
      try {
        new IdempotencyService(store, bad)
      } catch (e) {
        error = e as Error & { code?: string }
      }

      expect(error?.code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
    })
  }

  for (const [label, bad] of [
    ['ttl 0', { ttl: 0 }],
    ['lockTTL of three times the storeTimeout', { lockTTL: 3 * options.storeTimeout }],
    ['maxLockHold longer than a timer can wait', { maxLockHold: MAX_TIMER_DELAY + 1 * Millisecond }],
    ['retryAfter 0', { retryAfter: 0 }],
  ] as const) {
    it(`refuses ${label} on a call, before any store call`, async () => {
      expect((await caught(service.run('k1', async () => 'v', bad))).code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
      expect(store.calls.acquire).toBe(0)
    })
  }

  it('holds the key of a call for the maxLockHold it sets, and of another for the one of the service', async () => {
    const slow = await held('slow', 'v', { maxLockHold: 3 * options.maxLockHold })
    const plain = await held('plain')

    await vi.advanceTimersByTimeAsync(options.maxLockHold + lockTTL)

    expect((await caught(service.run('slow', async () => 'second'))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    expect(await service.run('plain', async () => 'second')).toEqual({ value: 'second', replayed: false })
    slow.release()
    plain.release()
    await Promise.allSettled([slow.result, plain.result])
  })

  // The service alone would renew every 10 seconds, long after a lease of 3 seconds lapsed.
  it('renews a call as often as its own lockTTL needs, and frees its key within that time after a crash', async () => {
    service.onDestroy()
    service = new IdempotencyService(store, { ...options, lockTTL: 30 * Second })
    const other = new IdempotencyService(store, options)
    const first = await held('k1', 'v', { lockTTL: 3 * Second })

    await vi.advanceTimersByTimeAsync(9 * Second)
    expect((await caught(other.run('k1', async () => 'second'))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    // What a crash leaves: the lease, and nobody to renew it.
    service.onDestroy()
    await vi.advanceTimersByTimeAsync(3 * Second)

    expect(await other.run('k1', async () => 'second')).toEqual({ value: 'second', replayed: false })
    first.release()
    await Promise.allSettled([first.result])
  })

  it('holds a claim that was never renewed for the lockTTL its call sets', async () => {
    const other = new IdempotencyService(store, options)
    const first = await held('k1', 'v', { lockTTL: 30 * Second })
    service.onDestroy()

    await vi.advanceTimersByTimeAsync(30 * Second - 1 * Millisecond)
    expect((await caught(other.run('k1', async () => 'second'))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    await vi.advanceTimersByTimeAsync(1 * Millisecond)

    expect(await other.run('k1', async () => 'second')).toEqual({ value: 'second', replayed: false })
    first.release()
    await Promise.allSettled([first.result])
  })

  it('tells a duplicate to wait for the retryAfter its own call sets', async () => {
    const first = await held('k1')

    const error = await caught(service.run('k1', async () => 'second', { retryAfter: 30 * Second }))

    expect((error as ErrIdempotencyInFlight).retryAfter).toBe(30 * Second)
    first.release()
    await first.result
  })

  // maxLockHold bounds the retries of a completion too, not only the renewals of work still running.
  it('retries a completion for the maxLockHold its call sets, longer or shorter than the one of the service', async () => {
    store.fault('complete', 'reject')
    await service.run('long', async () => 'v', { maxLockHold: 2 * options.maxLockHold })
    await service.run('short', async () => 'v', { maxLockHold: 2 * lockTTL })

    await vi.advanceTimersByTimeAsync(3 * lockTTL)
    store.heal('complete')
    expect(await service.run('short', async () => 'second')).toEqual({ value: 'second', replayed: false })
    store.fault('complete', 'reject')
    await vi.advanceTimersByTimeAsync(options.maxLockHold)
    store.heal('complete')
    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    expect(await service.run('long', async () => 'second')).toEqual({ value: 'v', replayed: true })
  })

  it('aborts the signal of a call at the maxLockHold it sets', async () => {
    const first = await held('k1', 'v', { maxLockHold: 1 * Second })

    await vi.advanceTimersByTimeAsync(999 * Millisecond)
    expect(first.execution.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1 * Millisecond)

    expect(first.execution.signal.aborted).toBe(true)
    first.release()
    await first.result
  })

  it('leaves the lease of the call that runs as it is when a duplicate sets another lockTTL', async () => {
    const other = new IdempotencyService(store, options)
    const first = await held('k1', 'v', { lockTTL: 30 * Second })
    service.onDestroy()

    await caught(other.run('k1', async () => 'second', { lockTTL: 3 * Second }))
    await vi.advanceTimersByTimeAsync(29 * Second)
    expect((await caught(other.run('k1', async () => 'second'))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    await vi.advanceTimersByTimeAsync(1 * Second)

    expect(await other.run('k1', async () => 'second')).toEqual({ value: 'second', replayed: false })
    first.release()
    await Promise.allSettled([first.result])
  })

  it('never lets the lease of a call lapse under a slow store, with the shortest lockTTL its service takes', async () => {
    class SlowStore extends MemoryIdempotencyStore {
      override async extend(lease: IdempotencyLease, ttl: Duration): Promise<boolean> {
        await new Promise(resolve => setTimeout(resolve, options.storeTimeout - 1 * Millisecond))
        return super.extend(lease, ttl)
      }
    }
    const slow = new SlowStore()
    service.onDestroy()
    service = new IdempotencyService(slow, { ...options, lockTTL: 30 * Second })
    const other = new IdempotencyService(slow, options)
    const first = await held('k1', 'v', { lockTTL: 3 * options.storeTimeout + 1 * Millisecond })

    const answers = new Set<unknown>()
    for (let i = 0; i < 200; i++) {
      await vi.advanceTimersByTimeAsync(100 * Millisecond)
      answers.add((await caught(other.run('k1', async () => 'second'))).code)
    }

    expect([...answers]).toEqual(['ERR_IDEMPOTENCY_IN_FLIGHT'])
    // Renewed no more, a lease of the call's own lockTTL lapses in this time. One of the service's 30 seconds does not.
    service.onDestroy()
    await vi.advanceTimersByTimeAsync(4 * options.storeTimeout + 1 * Millisecond)
    expect(await other.run('k1', async () => 'second')).toEqual({ value: 'second', replayed: false })
    first.release()
    await Promise.allSettled([first.result])
  })

  // Validated once, when the service is built: a write past that would skip every check.
  it('keeps its resolved options from being changed, a member or the whole', () => {
    const writeMember = (): void => {
      ;(service.options as { storeTimeout: number }).storeTimeout = 10 * lockTTL
    }
    const replace = (): void => {
      ;(service as { options: unknown }).options = { ...service.options, storeTimeout: 10 * lockTTL }
    }

    expect(writeMember).toThrow(TypeError)
    expect(replace).toThrow(TypeError)
    expect(service.options.storeTimeout).toBe(options.storeTimeout)
  })

  it("uses the service's ttl for a call that passes ttl: undefined", async () => {
    const withTTL = new IdempotencyService(store, { ...options, ttl: 7 * Second })

    await withTTL.run('k1', async () => 'v', { ttl: undefined })

    expect(store.written[0]!.ttl).toBe(7 * Second)
  })

  it('stores what the function completed itself, once, and refuses a second completion', async () => {
    let execution!: IdempotentExecution<string>

    const result = await service.run<string>('k1', async e => {
      execution = e
      await e.complete('completed')
      return 'returned'
    })

    expect(result).toEqual({ value: 'returned', replayed: false })
    expect(store.calls.complete).toBe(1)
    expect((await caught(execution.complete('again'))).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(await service.run('k1', async () => 'third')).toEqual({ value: 'completed', replayed: true })
  })

  // A handler's transactional write is out when the timeout's 503 is stored: the 503 must wait for it, not be dropped.
  it('stores a completion made while another write was out, once that write failed', async () => {
    const attempt = await service.begin<string>('k1')
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }
    const { execution } = attempt
    const releaseWrite = store.hold('complete')
    store.fault('complete', 'reject', 1)

    const transactional = execution.complete('in a transaction', { transaction: {} })
    const plain = execution.complete('timed out')
    releaseWrite()

    expect((await caught(transactional)).code).toBe('ERR_IDEMPOTENCY_STORE')
    await plain
    expect(execution.state).toBe('settled')
    expect(await service.run('k1', async () => 'again')).toEqual({ value: 'timed out', replayed: true })
  })

  it('refuses a completion made while another write was out, once that write landed', async () => {
    const attempt = await service.begin<string>('k1')
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }
    const { execution } = attempt
    const releaseWrite = store.hold('complete')

    const first = execution.complete('first')
    const second = execution.complete('second')
    releaseWrite()

    await first
    expect((await caught(second)).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(await service.run('k1', async () => 'again')).toEqual({ value: 'first', replayed: true })
  })

  it('never starts renewing a lease claimed after it was destroyed', async () => {
    const releaseAcquire = store.hold('acquire')
    const claiming = service.begin('k1')

    service.onDestroy()
    releaseAcquire()
    expect((await claiming).state).toBe('acquired')
    await vi.advanceTimersByTimeAsync(2 * lockTTL)

    expect(store.calls.extend).toBe(0)
  })

  it('stops renewing leases once destroyed', async () => {
    const first = await held('k1')
    const extends_ = store.calls.extend

    service.onDestroy()
    await vi.advanceTimersByTimeAsync(2 * lockTTL)

    expect(store.calls.extend).toBe(extends_)
    first.release()
    await first.result
  })
})

describe('IdempotencyService.run with a transactional completion', () => {
  let staging: StagingStore

  class GatedStore extends StagingStore {
    gate: Promise<void> | undefined

    override async complete(
      lease: IdempotencyLease,
      outcome: Uint8Array,
      ttl: Duration,
      completeOptions?: IdempotencyCompleteOptions,
    ): Promise<boolean> {
      if (completeOptions?.transaction !== undefined) {
        await this.gate
      }

      return super.complete(lease, outcome, ttl, completeOptions)
    }
  }

  beforeEach(() => {
    staging = new StagingStore()
    service = new IdempotencyService(staging, options)
  })

  it('replays the value completed in a transaction that committed, not the value returned after it', async () => {
    const lost = vi.fn()
    service.events.on('lease-lost', lost)
    let execution!: IdempotentExecution<string>

    await service.run<string>('k1', async e => {
      execution = e
      const tx = staging.begin()
      await e.complete('committed', { transaction: tx })
      expect(e.state).toBe('provisional')
      await tx.commit()
      return 'returned'
    })

    expect(execution.state).toBe('settled')
    expect(lost).not.toHaveBeenCalled()
    expect(await service.run('k1', async () => 'third')).toEqual({ value: 'committed', replayed: true })
  })

  // The transaction decides, as it does for a request: a rollback undid the work, so a retry may run it.
  it('runs the call again, once the lease lapses, when the transaction rolled back and the function then threw', async () => {
    const fn = vi.fn(async (e: IdempotentExecution<string>) => {
      const tx = staging.begin()
      await e.complete('committed', { transaction: tx })
      tx.rollback()
      throw new Error('after rollback')
    })

    await caught(service.run('k1', fn))

    expect((await caught(service.run('k1', fn))).code).toBe('ERR_IDEMPOTENCY_IN_FLIGHT')
    await vi.advanceTimersByTimeAsync(lockTTL + 1 * Millisecond)
    expect((await caught(service.run('k1', fn))).message).toBe('after rollback')
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('gives the call that runs again after a rollback the key hash of the first, and another scope a different one', async () => {
    const hashes: string[] = []
    const fn = async (e: IdempotentExecution<string>): Promise<string> => {
      hashes.push(e.keyHash)
      const tx = staging.begin()
      await e.complete('committed', { transaction: tx })
      tx.rollback()
      throw new Error('after rollback')
    }

    await caught(service.run('k1', fn, { scope: 'a' }))
    await vi.advanceTimersByTimeAsync(lockTTL + 1 * Millisecond)
    await caught(service.run('k1', fn, { scope: 'a' }))
    await caught(service.run('k1', fn, { scope: 'b' }))

    expect(hashes).toHaveLength(3)
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(hashes[1]).toBe(hashes[0])
    expect(hashes[2]).toMatch(/^[0-9a-f]{64}$/)
    expect(hashes[2]).not.toBe(hashes[0])
  })

  it('refuses a duplicate when the function stored its failure in a new transaction after a rollback', async () => {
    const fn = vi.fn(async (e: IdempotentExecution<string>) => {
      const first = staging.begin()
      await e.complete('charged', { transaction: first })
      first.rollback()

      const error = new Error('charged, then rolled back')
      const second = staging.begin()
      await e.fail(error, { transaction: second })
      await second.commit()
      throw error
    })

    await caught(service.run('k1', fn))

    expect((await caught(service.run('k1', fn))).code).toBe('ERR_IDEMPOTENT_OPERATION_FAILED')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  // Resolved, it would tell the caller that retries are refused, while nothing was stored and a retry charges again.
  it('rejects a failure given without a transaction after a transactional completion', async () => {
    const attempt = await service.begin('k1')
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }
    const { execution } = attempt
    await execution.complete('v', { transaction: staging.begin() })

    expect((await caught(execution.fail(new Error('after')))).code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
    expect(execution.state).toBe('provisional')
  })

  // The failure is given while the transactional write is out: it waits, and finds the transaction decides.
  it('rejects a failure given without a transaction while a transactional completion is out', async () => {
    const gated = new GatedStore()
    const gate = latch()
    gated.gate = gate.promise
    service = new IdempotencyService(gated, options)
    const attempt = await service.begin<string>('k1')
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }
    const { execution } = attempt

    const transactional = execution.complete('v', { transaction: gated.begin() })
    let answered = false
    const failing = caught(execution.fail(new Error('after'))).finally(() => {
      answered = true
    })
    await vi.advanceTimersByTimeAsync(0)
    const answeredEarly = answered
    gate.open()
    await transactional

    expect(answeredEarly).toBe(false)
    expect((await failing).code).toBe('ERR_IDEMPOTENCY_CONFIGURATION')
    expect(execution.state).toBe('provisional')
  })

  // A caller's transaction around `run` holds the record until after `run` returns: the final write must not wait on it.
  it('returns without waiting for the final write while the caller transaction is still open', async () => {
    class LockingStore extends StagingStore {
      override complete(
        lease: IdempotencyLease,
        outcome: Uint8Array,
        ttl: Duration,
        completeOptions?: IdempotencyCompleteOptions,
      ): Promise<boolean> {
        return completeOptions?.transaction === undefined
          ? new Promise<boolean>(() => {})
          : super.complete(lease, outcome, ttl, completeOptions)
      }
    }
    const locking = new LockingStore()
    service = new IdempotencyService(locking, options)
    const tx = locking.begin()
    let returned = false

    const result = service
      .run<string>('k1', async e => {
        await e.complete('committed', { transaction: tx })
        return 'returned'
      })
      .then(r => {
        returned = true
        return r
      })
    await vi.advanceTimersByTimeAsync(0)

    expect(returned).toBe(true)
    expect(await result).toEqual({ value: 'returned', replayed: false })
    await tx.commit()
    expect(await service.run('k1', async () => 'third')).toEqual({ value: 'committed', replayed: true })
  })

  it('returns without waiting for the release while the caller transaction is still open', async () => {
    class LockingStore extends StagingStore {
      override release(lease: IdempotencyLease, releaseOptions?: IdempotencyStoreCallOptions): Promise<boolean> {
        void lease
        void releaseOptions
        return new Promise<boolean>(() => {})
      }
    }
    const locking = new LockingStore()
    service = new IdempotencyService(locking, options)
    const tx = locking.begin()
    let returned = false

    void service
      .run<string>(
        'k1',
        async e => {
          await e.complete('committed', { transaction: tx })
          return 'returned'
        },
        { storeIf: () => false },
      )
      .then(() => {
        returned = true
      })
    await vi.advanceTimersByTimeAsync(0)

    expect(returned).toBe(true)
    tx.rollback()
  })

  // The caller's transaction decides: one that rolls back after `run` returned must not leave the returned value
  // stored for a retry to replay, as though the payment had happened.
  it('runs a call again once the caller transaction around it rolled back after it returned', async () => {
    let tx!: StagedTransaction
    const fn = vi.fn(async (e: IdempotentExecution<string>) => {
      tx = staging.begin()
      await e.complete('charged', { transaction: tx })
      return 'charged'
    })

    await service.run('k1', fn)
    tx.rollback()
    await vi.advanceTimersByTimeAsync(lockTTL + 1 * Millisecond)

    expect(await service.run('k1', fn)).toEqual({ value: 'charged', replayed: false })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  // A handler's transactional write is out when the timeout's 503 is completed: the 503 waits for it, and once it
  // succeeded the transaction decides, so the 503 is not written over it.
  it('leaves the record to a transactional write that landed while a later completion waited', async () => {
    const gated = new GatedStore()
    const gate = latch()
    gated.gate = gate.promise
    service = new IdempotencyService(gated, options)
    const attempt = await service.begin<string>('k1')
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }
    const { execution } = attempt
    const tx = gated.begin()

    const transactional = execution.complete('in a transaction', { transaction: tx })
    const timedOut = execution.complete('timed out')
    gate.open()
    await transactional
    await timedOut
    expect(execution.state).toBe('settled')
    tx.rollback()
    await vi.advanceTimersByTimeAsync(lockTTL + 1 * Millisecond)

    expect(await service.run('k1', async () => 'again')).toEqual({ value: 'again', replayed: false })
  })

  it('keeps the committed value when the function threw after the commit', async () => {
    await caught(
      service.run('k1', async e => {
        const tx = staging.begin()
        await e.complete('committed', { transaction: tx })
        await tx.commit()
        throw new Error('after commit')
      }),
    )

    expect(await service.run('k1', async () => 'third')).toEqual({ value: 'committed', replayed: true })
  })
})

describe('IdempotencyService answers that come late or out of order', () => {
  let deferred: DeferredStore
  let events: { completed: number; lost: number; storeErrors: string[] }

  beforeEach(() => {
    deferred = new DeferredStore()
    service = new IdempotencyService(deferred, options)
    events = { completed: 0, lost: 0, storeErrors: [] }
    service.events.on('completed', () => void events.completed++)
    service.events.on('lease-lost', () => void events.lost++)
    service.events.on('store-error', e => void events.storeErrors.push(e.operation))
  })

  /** Runs `k1` until its completion is cut at storeTimeout with nothing written: the execution is then pending. */
  async function pending(): Promise<IdempotentExecution> {
    deferred.deferred.add('complete')
    let execution!: IdempotentExecution
    const result = service.run('k1', async e => {
      execution = e
      return 'v'
    })
    await vi.advanceTimersByTimeAsync(options.storeTimeout)
    await result
    expect(execution.state).toBe('pending')
    return execution
  }

  it('hands back a lease the store granted after the claim was cut, so the key is free again', async () => {
    deferred.deferred.add('acquire')
    const cut = caught(service.run('k1', async () => 'v'))
    await vi.advanceTimersByTimeAsync(options.storeTimeout)
    expect((await cut).code).toBe('ERR_IDEMPOTENCY_STORE')

    deferred.deferred.delete('acquire')
    deferred.waiting.acquire[0]!()
    await vi.advanceTimersByTimeAsync(0)

    expect(deferred.releases).toBe(1)
    expect(await service.run('k1', async () => 'second')).toEqual({ value: 'second', replayed: false })
  })

  it('reports a late lease it cannot hand back as a store error', async () => {
    deferred.failRelease = true
    deferred.deferred.add('acquire')
    const cut = caught(service.run('k1', async () => 'v'))
    await vi.advanceTimersByTimeAsync(options.storeTimeout)
    await cut

    deferred.waiting.acquire[0]!()
    await vi.advanceTimersByTimeAsync(0)

    expect(events.storeErrors).toEqual(['acquire', 'release'])
  })

  it('leaves a late answer that found the key completed alone', async () => {
    await service.run('k1', async () => 'v')
    deferred.deferred.add('acquire')
    const cut = caught(service.run('k1', async () => 'other'))
    await vi.advanceTimersByTimeAsync(options.storeTimeout)
    await cut

    deferred.waiting.acquire[0]!()
    await vi.advanceTimersByTimeAsync(0)

    expect(deferred.releases).toBe(0)
  })

  it('settles once when a cut write landed before its retry answered', async () => {
    const execution = await pending()
    await vi.advanceTimersByTimeAsync(lockTTL / 3 - options.storeTimeout)
    expect(deferred.waiting.complete.length).toBe(2)

    deferred.waiting.complete[0]!()
    await vi.advanceTimersByTimeAsync(0)
    deferred.waiting.complete[1]!()
    await vi.advanceTimersByTimeAsync(0)

    expect(execution.state).toBe('settled')
    expect([events.completed, events.lost]).toEqual([1, 0])
    deferred.deferred.clear()
    expect(await service.run('k1', async () => 'other')).toEqual({ value: 'v', replayed: true })
  })
})

describe('IdempotencyExecution settled by hand', () => {
  async function acquired(key = 'k1'): Promise<IdempotentExecution> {
    const attempt = await service.begin(key)
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }

    return attempt.execution
  }

  it('rethrows what the function threw after it settled its own execution, and keeps what it stored', async () => {
    const thrown = new Error('after complete')

    const error = await caught(
      service.run('k1', async e => {
        await e.complete('v')
        throw thrown
      }),
    )

    expect(error).toBe(thrown)
    expect(await service.run('k1', async () => 'other')).toEqual({ value: 'v', replayed: true })
  })

  it('waits for a completion in flight before a release, which then gives nothing back', async () => {
    const execution = await acquired()
    const open = store.hold('complete')

    const completing = execution.complete('v')
    const releasing = execution.release()
    open()
    await completing
    await releasing

    expect(store.calls.release).toBe(0)
    expect(await service.run('k1', async () => 'other')).toEqual({ value: 'v', replayed: true })
  })

  it('reports a release the store refuses as a store error, and resolves', async () => {
    const storeErrors: string[] = []
    service.events.on('store-error', e => void storeErrors.push(e.operation))
    const execution = await acquired()
    store.fault('release', 'reject')

    await execution.release()

    expect(storeErrors).toEqual(['release'])
  })

  it('makes a second completion wait for the first, then refuses it', async () => {
    const execution = await acquired()
    const open = store.hold('complete')

    const first = execution.complete('first')
    const second = caught(execution.complete('second'))
    open()
    await first

    expect((await second).code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(await service.run('k1', async () => 'other')).toEqual({ value: 'first', replayed: true })
  })

  it('keeps renewing after a renewal the store rejects', async () => {
    const storeErrors: string[] = []
    service.events.on('store-error', e => void storeErrors.push(e.operation))
    await acquired()
    store.fault('extend', 'reject', 1)

    await vi.advanceTimersByTimeAsync(lockTTL / 3)
    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    expect(storeErrors).toEqual(['extend'])
    expect(store.calls.extend).toBe(2)
  })

  it('loses the lease when the retry of a failed completion finds it taken', async () => {
    const lost = vi.fn()
    service.events.on('lease-lost', lost)
    store.fault('complete', 'reject', 1)
    let execution!: IdempotentExecution
    await service.run('k1', async e => {
      execution = e
      return 'v'
    })
    expect(execution.state).toBe('pending')

    store.fault('complete', 'false', 1)
    await vi.advanceTimersByTimeAsync(lockTTL / 3)

    expect(execution.state).toBe('lost')
    expect(lost).toHaveBeenCalledTimes(1)
  })
})

describe('IdempotencyExecution with two transactional writes', () => {
  let staging: StagingStore

  beforeEach(() => {
    staging = new StagingStore()
    service = new IdempotencyService(staging, options)
  })

  it('accepts a failure written in a transaction after a value written in it, reporting both writes as transactional', async () => {
    const completed = vi.fn()
    service.events.on('completed', completed)
    const attempt = await service.begin('k1')
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }
    const tx = staging.begin()

    await attempt.execution.complete('v', { transaction: tx })
    await attempt.execution.fail(new Error('after'), { transaction: tx })

    expect(completed.mock.calls.map(([e]) => [e.outcome, e.transactional])).toEqual([
      ['value', true],
      ['error', true],
    ])
  })

  it('loses the lease when the second transactional write finds the key taken over', async () => {
    const lost = vi.fn()
    service.events.on('lease-lost', lost)
    const attempt = await service.begin('k1')
    if (attempt.state !== 'acquired') {
      throw new Error('expected the key to be acquired')
    }
    const tx = staging.begin()
    await attempt.execution.complete('v', { transaction: tx })
    await vi.advanceTimersByTimeAsync(lockTTL + 1 * Millisecond)
    expect((await service.begin('k1')).state).toBe('acquired')

    const error = await caught(attempt.execution.fail(new Error('after'), { transaction: tx }))

    expect(error.code).toBe('ERR_IDEMPOTENCY_LEASE_LOST')
    expect(lost).toHaveBeenCalledTimes(1)
  })
})

describe('IIdempotencyService', () => {
  it('is the class for the unnamed instance', () => {
    expect(IIdempotencyService()).toBe(IdempotencyService)
    expect(IIdempotencyService('default')).toBe(IdempotencyService)
  })

  it('is one key per named instance', () => {
    expect(IIdempotencyService('payments')).toBe(IIdempotencyService('payments'))
    expect(IIdempotencyService('payments')).not.toBe(IIdempotencyService('orders'))
    expect(IIdempotencyService('payments')).not.toBe(IIdempotencyService())
  })
})
