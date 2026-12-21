import type { Logger } from '@caffeinejs/application/logger'
import { token, type OnDestroy } from '@caffeinejs/di'
import { formatDuration, MAX_TIMER_DELAY, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { backendCall } from './_backend_call.js'
import { acquireChannel, onceChannel, publishContended, traced, withLockChannel, type Writable } from './_channels.js'
import { HeldLock } from './_lock.js'
import { type DistLockBackend, type LockLease } from './backend.js'
import { ErrDistLockConfiguration, ErrLockFencingToken, ErrLockNotAcquired } from './errors.js'
import type {
  AcquireContext,
  AcquireMode,
  AcquireOutcome,
  OnceContext,
  OnceOutcome,
  WithLockContext,
} from './observability/channels.js'
import { LockEvents } from './observability/events.js'
import { type DistLockOptions } from './options.js'

/** A lease this process currently holds. */
export interface Lock {
  readonly key: string

  /**
   * A number that grows with every acquisition of this key. Send it with each write the lock protects, and have the
   * store compare it and write in one step, refusing a number lower than the last one it accepted for the data this
   * key protects. Once a newer holder's write has landed, that refuses the writes of a holder that paused past its
   * lease; one that lands before is accepted.
   */
  readonly fencingToken: number

  /**
   * The secret this holder extends and releases the key with. Whoever has it can release the key. It is not the
   * value to fence a write with: it does not grow.
   */
  readonly holderID: string

  /** Identifies this lease in every event it produces, from acquisition to release. */
  readonly leaseID: number

  /** Epoch milliseconds the lease is good until, as the backend reported it. */
  readonly expiresAt: number

  /**
   * Aborts when this lock stops protecting the work: with an `ErrLockLost` when the lease is lost, and with the
   * platform's `AbortError` when the lock is released. Pass it to the calls the critical section makes.
   *
   * A timer notices a lease that runs out, so code that blocks the event loop past the deadline is told once it
   * yields.
   */
  readonly signal: AbortSignal

  /**
   * Whether this lock no longer protects the work: the lease ran out, the backend refused to extend it, the lock was
   * released, or the `once` action it was handed to ended.
   */
  get lost(): boolean

  /**
   * Extends the lease to at least `ttl` from now; a lease with more time left keeps it. Without `ttl`, the lease's
   * duration when the extension is sent: the one it was acquired with, or the last an explicit extend asked for. To
   * give the key up early, `release()` it.
   *
   * Waits for an extension already on the wire before it sends.
   *
   * `false` means the lock was already `lost`, so whatever the critical section is doing is no longer
   * protected.
   *
   * @throws ErrLockBackendTimeout when no answer comes within `backendTimeout`, waiting included. The extension may
   *   still land; when it does, the lock applies it.
   */
  extend(ttl?: Duration): Promise<boolean>

  /**
   * Releases the key while this holder still has it. After a lost lease the backend decides: a key another holder
   * took is left alone. Does nothing once the `once` action this lock was handed to has ended. Releasing twice is
   * harmless.
   *
   * @throws ErrLockBackendTimeout when the backend does not answer within `backendTimeout`. The key may or may not
   *   have been released.
   */
  release(): Promise<void>

  [Symbol.asyncDispose](): Promise<void>
}

/** How a single acquisition behaves. Each member falls back to the value the feature was configured with. */
export interface AcquireOptions {
  /**
   * How long the lease is good for without a renewal: how soon another replica can take the key after this process
   * stops renewing it.
   */
  ttl?: Duration

  /** How long `acquire` keeps retrying before it gives up. `0` makes it a single attempt. */
  wait?: Duration

  /** How long to pause between attempts, before jitter. */
  retryDelay?: Duration

  /**
   * Renews the lease in the background for as long as the lock is held, every third of `ttl`. On by default, so a
   * lock that is never released keeps its key for as long as the process lives.
   *
   * `false` lets the lease run out `ttl` after it was acquired or last extended, whatever the holder is doing.
   */
  renew?: boolean

  signal?: AbortSignal
}

/** How one {@link DistLock.once} call behaves. */
export interface OnceOptions {
  /**
   * The window the key stays taken for, measured from the moment it was acquired — not from when the action
   * finished, so a job running on a fixed period does not drift.
   */
  ttl?: Duration

  /**
   * Renews the lease while the action runs, so work outliving `ttl` does not reopen the window underneath
   * itself. The window then ends one `ttl` after the last renewal rather than after the acquisition. Off by default.
   */
  renew?: boolean

  /** Whether a throwing action gives the key back, letting another caller retry inside the window. Defaults to `true`. */
  releaseOnError?: boolean

  signal?: AbortSignal
}

/** What {@link DistLock.once} reports: whether this caller is the one that ran the action. */
export type OnceResult<T> =
  | { readonly executed: true; readonly result: T }
  | { readonly executed: false; readonly result?: undefined }

/**
 * Mutual exclusion across every replica of an application, over whatever backend was installed.
 */
export interface DistLock {
  /**
   * What this lock service did, as typed events: `lock.events.on('lost', ...)`.
   *
   * Each event is what the matching `node:diagnostics_channel` published, narrowed to this service. A listener
   * that throws or rejects is logged once per event on the lock service's logger and never reaches the lock.
   */
  readonly events: LockEvents

  /**
   * One attempt. `undefined` when the key is held by someone else, or when the backend granted it only after its
   * lease had run out: the service then tries to hand the key back.
   *
   * It takes at most one `backendTimeout`, and one more when the backend grants a key the service hands back: one
   * whose lease had run out, or with an invalid fencing token.
   *
   * @throws ErrLockFencingToken when the backend grants the key with a fencing token that is not a positive safe
   *   integer.
   * @throws ErrLockBackendTimeout when the backend does not answer within `backendTimeout`.
   */
  tryAcquire(key: string, options?: AcquireOptions): Promise<Lock | undefined>

  /**
   * Retries until the key is taken.
   *
   * It takes at most `wait` and one `backendTimeout`, and one more when the backend grants a key the service hands
   * back: one whose lease had run out, or with an invalid fencing token.
   *
   * @throws ErrLockNotAcquired when the `wait` budget runs out, and whatever `signal` aborted with when it aborts.
   * @throws ErrLockFencingToken when the backend grants the key with a fencing token that is not a positive safe
   *   integer.
   * @throws ErrLockBackendTimeout when the backend does not answer an attempt within `backendTimeout`. An attempt that
   *   times out or fails is not retried.
   */
  acquire(key: string, options?: AcquireOptions): Promise<Lock>

  /**
   * Acquires the key, runs the action, and releases in a `finally`, on success and on throw alike. A release that
   * fails is logged and does not change what the call resolves or rejects with.
   *
   * @throws ErrLockBackendTimeout when the backend does not answer an attempt within `backendTimeout`. An attempt that
   *   times out or fails is not retried.
   */
  withLock<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options?: AcquireOptions): Promise<T>

  /**
   * Runs the action at most once per window across every replica, and returns immediately when somebody else
   * already has it.
   *
   * The key is **not** released when the action succeeds: what is left of the lease is the window, which is
   * what keeps a later caller out as well as a concurrent one.
   *
   * The action receives the lock it runs under. An action that calls `lock.release()` gives the window up. When the
   * action ends, so does its hold on the lock: `lock.signal` aborts, and `lock.release()` and `lock.extend()` do
   * nothing from then on, so a window still standing stays.
   *
   * @throws ErrLockBackendTimeout when the backend does not answer within `backendTimeout`.
   */
  once<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options?: OnceOptions): Promise<OnceResult<T>>
}

/**
 * The injection key of the lock service, under the same name as its type. The `distlock` feature binds it.
 *
 * ```ts
 * @Injectable([DistLock])
 * class Migrations {
 *   constructor(private readonly locks: DistLock) {}
 * }
 * ```
 */
export const DistLock = token<DistLock>(Symbol.for('@caffeinejs/distlock:dist-lock'))

/**
 * The lock service the `distlock` feature publishes under the `DistLock` key.
 *
 * Construct one directly to use the package without an application. Its options are the defaults a call falls
 * back to when it carries none of its own. Pass `newNoopLogger()` from `@caffeinejs/application/logger` as `log`
 * to keep it silent.
 *
 * Waiting, retrying, backoff and jitter all happen here rather than in the backend, which only ever makes one
 * attempt.
 */
export class CaffeineDistLock implements DistLock, OnDestroy {
  readonly backend: DistLockBackend
  readonly options: DistLockOptions
  readonly log: Logger

  readonly #renewing = new Set<HeldLock>()
  // The hand-backs on the wire: disposal waits for them.
  readonly #handBacks = new Set<Promise<unknown>>()
  #disposed = false
  #events: LockEvents | undefined

  constructor(backend: DistLockBackend, options: DistLockOptions, log: Logger) {
    this.backend = backend
    this.options = options
    this.log = log
  }

  get events(): LockEvents {
    this.#events ??= new LockEvents(this, this.log)
    return this.#events
  }

  /**
   * Stops every renewal timer when the container is disposed, and waits for the renewals and hand-backs already in
   * flight, each for at most `backendTimeout`.
   *
   * Once this resolves the service starts no write of its own: no renewal, and no hand-back of a key granted after
   * its caller gave up. That is what makes disposal a point an adapter can be torn down after. A call a caller makes
   * still goes out: an acquisition (with the hand-back of a grant it refuses), a holder's `extend()` or `release()`. The listeners on {@link events} are removed last, so they still hear
   * about those renewals.
   *
   * Held keys are left alone: `withLock` releases on its own path, and a `once` window has to outlive the
   * process that opened it or the next replica up would redo the work. A lock still held is told when its lease
   * then runs out: its signal aborts at the deadline. A lock acquired from here on is never renewed.
   */
  async onDestroy(): Promise<void> {
    this.#disposed = true

    const locks = [...this.#renewing]
    this.#renewing.clear()

    for (const lock of locks) {
      lock.stopRenewal()
    }

    await Promise.all([...locks.map(lock => lock.settled()), ...this.#handBacks])

    this.#events?.removeAllListeners()
  }

  async tryAcquire(key: string, options: AcquireOptions = {}): Promise<Lock | undefined> {
    const ttl = options.ttl ?? this.options.ttl

    return traced(
      acquireChannel,
      () => this.#acquireContext(key, 'try', ttl, 0),
      ctx => this.#tryAcquire(key, ttl, options.renew !== false, options.signal, ctx),
    )
  }

  async acquire(key: string, options: AcquireOptions = {}): Promise<Lock> {
    return this.#acquireTraced(key, options)
  }

  async withLock<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options: AcquireOptions = {}): Promise<T> {
    return traced(
      withLockChannel,
      (): Writable<WithLockContext> => ({ service: this, key }),
      ctx => this.#withLock(key, fn, options, ctx),
    )
  }

  async once<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options: OnceOptions = {}): Promise<OnceResult<T>> {
    const ttl = options.ttl ?? this.options.ttl

    return traced(
      onceChannel,
      (): Writable<OnceContext> => ({ service: this, key, ttl }),
      ctx => this.#once(key, fn, ttl, options, ctx),
    )
  }

  #acquireTraced(key: string, options: AcquireOptions, parent?: WithLockContext): Promise<HeldLock> {
    const ttl = options.ttl ?? this.options.ttl
    const wait = options.wait ?? this.options.wait
    const retryDelay = options.retryDelay ?? this.options.retryDelay

    if (retryDelay > MAX_TIMER_DELAY) {
      throw new ErrDistLockConfiguration(
        errMessage(
          `Cannot acquire lock "${key}": retry delay "${formatDuration(retryDelay)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
        )
          .solutions('Pass a shorter delay, for example { retryDelay: 100 * Millisecond }')
          .reference('@caffeinejs/distlock', ErrDistLockConfiguration)
          .build(),
      )
    }

    return traced(
      acquireChannel,
      () => this.#acquireContext(key, 'wait', ttl, wait, parent),
      ctx => this.#acquire(key, ttl, wait, options, ctx),
    )
  }

  async #tryAcquire(
    key: string,
    ttl: Duration,
    renew: boolean,
    signal: AbortSignal | undefined,
    ctx: Writable<AcquireContext> | undefined,
  ): Promise<HeldLock | undefined> {
    const started = Date.now()

    let lease: LockLease | undefined
    try {
      lease = await this.#attempt(key, ttl, signal, 1)
    } catch (error) {
      this.#settleAcquire(ctx, key, signal?.aborted === true ? 'aborted' : 'error', 1, started)
      throw error
    }

    if (lease === undefined) {
      this.#settleAcquire(ctx, key, 'held', 1, started)
      return undefined
    }

    const lock = new HeldLock(this, lease, ttl, this.#renewalsOf(renew))
    this.#settleAcquire(ctx, key, 'acquired', 1, started, lock)

    return lock
  }

  async #acquire(
    key: string,
    ttl: Duration,
    wait: Duration,
    options: AcquireOptions,
    ctx: Writable<AcquireContext> | undefined,
  ): Promise<HeldLock> {
    const retryDelay = options.retryDelay ?? this.options.retryDelay
    const started = Date.now()
    const deadline = started + wait
    const tally = { attempts: 0 }

    let lease: LockLease | undefined
    try {
      lease = await this.#retry(key, ttl, deadline, retryDelay, options.signal, tally)
    } catch (error) {
      this.#settleAcquire(ctx, key, options.signal?.aborted === true ? 'aborted' : 'error', tally.attempts, started)
      throw error
    }

    if (lease === undefined) {
      this.#settleAcquire(ctx, key, 'timeout', tally.attempts, started)
      throw new ErrLockNotAcquired(key, wait)
    }

    const lock = new HeldLock(this, lease, ttl, this.#renewalsOf(options.renew !== false))
    this.#settleAcquire(ctx, key, 'acquired', tally.attempts, started, lock)

    return lock
  }

  // Attempts until the key is taken or the deadline passes, which is `undefined`. Counts into `tally` so a
  // caller that sees it throw still knows how many attempts were made.
  async #retry(
    key: string,
    ttl: Duration,
    deadline: number,
    retryDelay: Duration,
    signal: AbortSignal | undefined,
    tally: { attempts: number },
  ): Promise<LockLease | undefined> {
    for (;;) {
      signal?.throwIfAborted()

      tally.attempts += 1
      const lease = await this.#attempt(key, ttl, signal, tally.attempts)
      if (lease !== undefined) {
        return lease
      }

      const now = Date.now()
      if (now >= deadline) {
        return undefined
      }

      await sleep(Math.min(jittered(retryDelay, this.options.retryJitter), deadline - now, MAX_TIMER_DELAY), signal)
    }
  }

  // The set a new lock joins to renew, or none. After disposal nothing here starts a renewal: it would write to a
  // backend the application may have closed.
  #renewalsOf(renew: boolean): Set<HeldLock> | undefined {
    return renew && !this.#disposed ? this.#renewing : undefined
  }

  // The one place the backend is asked for a key.
  async #attempt(
    key: string,
    ttl: Duration,
    signal: AbortSignal | undefined,
    attempt: number,
  ): Promise<LockLease | undefined> {
    let lease: LockLease | undefined
    try {
      lease = await backendCall(
        'acquire',
        key,
        this.options.backendTimeout,
        signal,
        attemptSignal => this.backend.tryAcquire(key, ttl, attemptSignal),
        late => this.#lateGrant(key, late),
      )

      if (lease !== undefined && !(Number.isSafeInteger(lease.fencingToken) && lease.fencingToken >= 1)) {
        // Granted all the same: handed back, or the key stays taken for a whole lease with nobody holding it. The
        // refusal is what the caller sees; why the key could not be handed back travels as its cause.
        throw new ErrLockFencingToken(key, lease.fencingToken, await this.#handBack(key, lease))
      }
    } catch (error) {
      // A backend that gave up because the caller aborted did nothing wrong.
      if (signal?.aborted !== true) {
        this.log.warn({ err: error, key, operation: 'acquire' }, 'lock backend failed')
      }

      throw error
    }

    if (lease !== undefined && Date.now() >= lease.expiresAt) {
      // Granted after its lease ran out here: another holder may already have the key, so the caller must not start
      // on it. Handed back, and counted as an attempt that found the key held.
      this.log.warn({ key, ttlMs: ttl, operation: 'acquire' }, 'lock granted after its lease ran out')
      await this.#handBack(key, lease)
      lease = undefined
    }

    if (lease === undefined) {
      this.log.trace({ key, attempt }, 'lock contended')
      publishContended(() => ({ service: this, key, attempt }))
    }

    return lease
  }

  // Granted after this attempt gave up: nobody holds it. After disposal the backend may be gone, so it is left to its
  // lease.
  #lateGrant(key: string, lease: LockLease | undefined): void {
    if (lease === undefined) {
      return
    }

    if (this.#disposed) {
      this.log.warn({ key, operation: 'acquire' }, 'lock granted after the lock service was disposed')
      return
    }

    void this.#handBack(key, lease)
  }

  // Gives back a key nobody will hold, bounded by `backendTimeout`. Resolves the failure as `{ cause }` after logging
  // it; never rejects.
  #handBack(key: string, lease: LockLease): Promise<ErrorOptions | undefined> {
    const call = backendCall('release', key, this.options.backendTimeout, undefined, () =>
      this.backend.release(lease),
    ).then(
      () => undefined,
      (error: unknown) => {
        this.log.warn({ err: error, key, operation: 'release' }, 'lock backend failed')
        return { cause: error }
      },
    )
    this.#handBacks.add(call)
    void call.then(() => this.#handBacks.delete(call))

    return call
  }

  async #withLock<T>(
    key: string,
    fn: (lock: Lock) => T | Promise<T>,
    options: AcquireOptions,
    ctx: Writable<WithLockContext> | undefined,
  ): Promise<T> {
    const lock = await this.#acquireTraced(key, options, ctx)
    lock.within = ctx
    if (ctx !== undefined) {
      ctx.leaseID = lock.leaseID
    }

    try {
      return await fn(lock)
    } finally {
      settleHold(ctx, lock)
      // What the action did is what the caller asked about, its result or its failure. A release that fails was logged.
      await lock.release().catch(() => undefined)
    }
  }

  async #once<T>(
    key: string,
    fn: (lock: Lock) => T | Promise<T>,
    ttl: Duration,
    options: OnceOptions,
    ctx: Writable<OnceContext> | undefined,
  ): Promise<OnceResult<T>> {
    let lock: HeldLock | undefined
    try {
      lock = await traced(
        acquireChannel,
        () => this.#acquireContext(key, 'once', ttl, 0, ctx),
        actx => this.#tryAcquire(key, ttl, options.renew === true, options.signal, actx),
      )
    } catch (error) {
      this.#settleOnce(ctx, key, 'failed')
      throw error
    }

    if (lock === undefined) {
      this.#settleOnce(ctx, key, 'skipped')
      return { executed: false }
    }

    let result: T
    try {
      result = await fn(lock)
    } catch (error) {
      const lapsed = lock.lost
      const keep = options.releaseOnError === false
      // A release reports a lapse of its own; only a key left standing needs this call to say so.
      const warn = keep && lock.lapsedUnreported

      if (keep) {
        lock.leave()
      } else {
        await lock.release().catch(() => undefined)
      }

      this.#settleOnce(ctx, key, 'failed', lock, lapsed, warn)
      throw error
    }

    const lapsed = lock.lost
    const warn = lock.lapsedUnreported

    // Deliberately not released: what is left of the lease is the window, and it is what keeps the next
    // caller out as much as the concurrent one.
    lock.leave()
    this.#settleOnce(ctx, key, 'executed', lock, lapsed, warn)

    return { executed: true, result }
  }

  #acquireContext(
    key: string,
    mode: AcquireMode,
    ttl: Duration,
    wait: Duration,
    parent?: WithLockContext | OnceContext,
  ): Writable<AcquireContext> {
    return { service: this, key, mode, ttl, wait, parent }
  }

  #settleAcquire(
    ctx: Writable<AcquireContext> | undefined,
    key: string,
    outcome: AcquireOutcome,
    attempts: number,
    started: number,
    lock?: HeldLock,
  ): void {
    const waited = Date.now() - started

    if (ctx !== undefined) {
      ctx.outcome = outcome
      ctx.attempts = attempts
      ctx.waited = waited

      if (lock !== undefined) {
        ctx.leaseID = lock.leaseID
        ctx.fencingToken = lock.fencingToken
        ctx.expiresAt = lock.expiresAt
      }
    }

    switch (outcome) {
      case 'acquired':
        this.log.debug(
          { key, leaseID: lock?.leaseID, fencingToken: lock?.fencingToken, attempts, waitedMs: waited },
          'lock acquired',
        )
        return
      case 'timeout':
        this.log.warn({ key, attempts, waitedMs: waited }, 'lock acquisition timed out')
        return
      default:
        // `held` and `aborted` are ordinary answers; an `error` was already logged as a backend failure.
        this.log.debug({ key, outcome, attempts, waitedMs: waited }, 'lock not acquired')
    }
  }

  #settleOnce(
    ctx: Writable<OnceContext> | undefined,
    key: string,
    outcome: OnceOutcome,
    lock?: HeldLock,
    lapsed = false,
    warn = false,
  ): void {
    if (ctx !== undefined) {
      ctx.outcome = outcome
      ctx.leaseID = lock?.leaseID
      ctx.lapsed = lapsed
    }

    const fields = { key, leaseID: lock?.leaseID, outcome, lapsed }
    if (warn) {
      this.log.warn(fields, 'lock once outlived its lease')
    } else {
      this.log.debug(fields, 'lock once settled')
    }
  }
}

function settleHold(ctx: Writable<WithLockContext> | undefined, lock: HeldLock): void {
  if (ctx !== undefined) {
    ctx.held = Date.now() - lock.acquiredAt
    ctx.lapsed = lock.lost
  }
}

function jittered(delayMs: number, jitter: number): number {
  return jitter <= 0 ? delayMs : delayMs + Math.random() * delayMs * jitter
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve()
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason)
      return
    }

    let onAbort: (() => void) | undefined

    const timer = setTimeout(() => {
      if (onAbort !== undefined) {
        signal?.removeEventListener('abort', onAbort)
      }

      resolve()
    }, ms)
    timer.unref?.()

    if (signal !== undefined) {
      onAbort = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }

      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}
