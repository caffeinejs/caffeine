import type { Logger } from '@caffeinejs/application/logger'
import { token, type NamedToken, type OnDestroy } from '@caffeinejs/di'
import { formatDuration, MAX_TIMER_DELAY, Second, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { backendCall } from './_backend_call.js'
import { acquireChannel, onceChannel, publishContended, traced, withLockChannel, type Writable } from './_channels.js'
import { requireDuration } from './_durations.js'
import { HeldLock } from './_lock.js'
import { sleep, type Waiter } from './_sleep.js'
import { type DistLockBackend, type LockLease } from './backend.js'
import { systemClock, type LockClock } from './clock.js'
import { kWithdraw, LeaseElection, type Election, type LeadOptions } from './election.js'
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

// Why an acquisition ended without a lock.
type NotAcquired = ErrLockNotAcquired['reason']

// The longest the pause between two attempts grows to, before jitter. A longer `retryDelay` is kept as it is.
const MAX_RETRY_DELAY: Duration = 1 * Second

/** A lease this process currently holds. */
export interface Lock {
  readonly key: string

  /**
   * A number that grows with every acquisition of this key. Send it with each write the lock protects, and have the
   * store refuse, in the same step, a number lower than the last it accepted.
   */
  readonly fencingToken: number

  /** The secret this holder extends and releases the key with. Never fence a write with it: it does not grow. */
  readonly holderID: string

  /** Identifies this lease in every event it produces, from acquisition to release. */
  readonly leaseID: number

  /** Epoch milliseconds the lease is good until, as the backend reported it. */
  readonly expiresAt: number

  /**
   * Aborts with `ErrLockLost` when the lease is lost, and with an `AbortError` when the lock is released. Pass it to
   * the calls the critical section makes.
   */
  readonly signal: AbortSignal

  /** Whether this lock no longer protects the work. */
  get lost(): boolean

  /**
   * Extends the lease to at least `ttl` from now, or by its current duration when `ttl` is left out. Resolves `false`
   * when the lock was already lost.
   *
   * @throws ErrDistLockConfiguration when `ttl` is not a finite duration above 0.
   * @throws ErrLockBackendTimeout when the backend does not answer in time.
   */
  extend(ttl?: Duration): Promise<boolean>

  /**
   * Releases the key if this holder still has it. Resolves `true` when this call freed the key.
   *
   * @throws ErrLockBackendTimeout when the backend times out on a lock not known to be lost.
   */
  release(): Promise<boolean>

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

  /** The delay before the second attempt of `acquire`, before jitter. Later delays can be longer. */
  retryDelay?: Duration

  /**
   * Renews the lease in the background while the lock is held. On by default; with `false` the lease runs out `ttl`
   * after it was acquired or last extended.
   */
  renew?: boolean

  signal?: AbortSignal
}

export interface OnceOptions {
  /** The window the key stays taken for, measured from the moment it was acquired. */
  ttl?: Duration

  /** Renews the lease while the action runs, so the window ends one `ttl` after the last renewal. Off by default. */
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
  /** What this lock service did, as typed events: `lock.events.on('lost', ...)`. */
  readonly events: LockEvents

  /**
   * Makes one attempt to take the key. Resolves `undefined` when the key is held or the lock service is disposed.
   *
   * @throws ErrDistLockConfiguration when the key is empty or `ttl` is out of range.
   * @throws ErrLockFencingToken when the backend grants the key with an invalid fencing token.
   * @throws ErrLockBackendTimeout when the backend does not answer in time.
   */
  tryAcquire(key: string, options?: AcquireOptions): Promise<Lock | undefined>

  /**
   * Retries until the key is taken or `wait` runs out. An attempt that the backend fails or does not answer is not
   * retried.
   *
   * @throws ErrDistLockConfiguration when the key is empty or an option is out of range.
   * @throws ErrLockNotAcquired when `wait` runs out or the lock service is disposed: `reason` says which.
   * @throws ErrLockFencingToken when the backend grants the key with an invalid fencing token.
   * @throws ErrLockBackendTimeout when the backend does not answer an attempt in time.
   */
  acquire(key: string, options?: AcquireOptions): Promise<Lock>

  /**
   * Takes the key, runs the action, and releases the key whether the action succeeds or throws. A release that fails is
   * logged and does not change the result.
   *
   * @throws ErrDistLockConfiguration when the key is empty or an option is out of range.
   * @throws ErrLockNotAcquired when `wait` runs out or the lock service is disposed: `reason` says which.
   * @throws ErrLockBackendTimeout when the backend does not answer an attempt in time.
   */
  withLock<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options?: AcquireOptions): Promise<T>

  /**
   * Runs the action at most once per window across every replica, without waiting when another has the key. When the
   * action succeeds, the key stays taken until the window ends.
   *
   * @throws ErrDistLockConfiguration when the key is empty or `ttl` is out of range.
   * @throws ErrLockNotAcquired when the lock service is disposed.
   * @throws ErrLockBackendTimeout when the backend does not answer in time.
   */
  once<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options?: OnceOptions): Promise<OnceResult<T>>

  /**
   * Takes part in the election of one leader for `key`, and returns at once. Call it once for each key, name the key
   * after a role such as `"reports:hourly"`, and stop the election when its component is destroyed.
   *
   * @throws ErrDistLockConfiguration when the key is empty or `ttl` is out of range.
   */
  lead(key: string, options?: LeadOptions): Election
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

/** The instance name a feature carries when the application does not name one. */
export const DEFAULT_INSTANCE = 'default'

export type IDistLock = DistLock

/** The key of a named lock service: `@Injectable([IDistLock('reports')])`. Without a name it is `DistLock`. */
export function IDistLock(name: string = DEFAULT_INSTANCE): NamedToken<DistLock> {
  return name === DEFAULT_INSTANCE ? DistLock : token<DistLock>(Symbol.for(`@caffeinejs/distlock:dist-lock:${name}`))
}

/**
 * The lock service the `distlock` feature publishes under the `DistLock` key. Construct one directly to use the package
 * without an application.
 */
export class CaffeineDistLock implements DistLock, OnDestroy {
  readonly backend: DistLockBackend
  readonly options: DistLockOptions
  readonly log: Logger

  // The locks disposal releases, and the renewing `once` windows it leaves standing.
  readonly #held = new Set<HeldLock>()
  readonly #windows = new Set<HeldLock>()
  // The hand-backs on the wire: disposal waits for them.
  readonly #handBacks = new Set<Promise<unknown>>()
  // The callers waiting for each key, the one that has waited longest first, so that a lock on it that ends here wakes
  // that one.
  readonly #waiters = new Map<string, Set<Waiter>>()
  // The elections that were not stopped, so that a second one for a key is warned about.
  readonly #elections = new Set<LeaseElection>()
  // Aborts when disposal begins: nothing is granted from then on, and the callers waiting to try again wake.
  readonly #disposal = new AbortController()
  // Aborts when this service takes part in no more elections, which is before disposal under an application.
  readonly #withdrawal = new AbortController()
  #events: LockEvents | undefined
  readonly #clock: LockClock

  constructor(backend: DistLockBackend, options: DistLockOptions, log: Logger) {
    this.backend = backend
    this.options = options
    this.#clock = options.clock ?? systemClock
    this.log = log
  }

  get events(): LockEvents {
    this.#events ??= new LockEvents(this, this.log)
    return this.#events
  }

  /**
   * Shuts the lock service down: it grants no more locks and releases the ones held, except a `once` window. It does
   * not wait for work still running under a lock.
   */
  async onDestroy(): Promise<void> {
    this.#disposal.abort()
    this.#withdrawal.abort()

    const held = [...this.#held]
    const windows = [...this.#windows]
    for (const lock of windows) {
      lock.stopRenewal()
    }

    await Promise.all([
      // A release that fails was logged by the lock.
      ...held.map(lock => lock.release().catch(() => undefined)),
      // Held ones too: `release()` returns at once for a lock its holder is already releasing, whose extension may
      // still be on the wire.
      ...[...held, ...windows].map(lock => lock.settled()),
      ...this.#handBacks,
    ])

    this.#events?.removeAllListeners()
  }

  async tryAcquire(key: string, options: AcquireOptions = {}): Promise<Lock | undefined> {
    requireKey(key)

    const ttl = options.ttl ?? this.options.ttl
    requireTTL(key, ttl)

    return this.#tryAcquireTraced(key, 'try', ttl, options.renew !== false, options.signal)
  }

  async acquire(key: string, options: AcquireOptions = {}): Promise<Lock> {
    requireKey(key)

    return this.#acquireTraced(key, options)
  }

  async withLock<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options: AcquireOptions = {}): Promise<T> {
    requireKey(key)

    return traced(
      withLockChannel,
      (): Writable<WithLockContext> => ({ service: this, key }),
      ctx => this.#withLock(key, fn, options, ctx),
    )
  }

  async once<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options: OnceOptions = {}): Promise<OnceResult<T>> {
    requireKey(key)

    const ttl = options.ttl ?? this.options.ttl
    requireTTL(key, ttl)

    return traced(
      onceChannel,
      (): Writable<OnceContext> => ({ service: this, key, ttl }),
      ctx => this.#once(key, fn, ttl, options, ctx),
    )
  }

  lead(key: string, options: LeadOptions = {}): Election {
    requireKey(key)
    // Here, not left to the attempts: the election swallows what they reject with.
    requireTTL(key, options.ttl ?? this.options.ttl)

    return new LeaseElection(this, this.#clock, key, options, this.#withdrawal.signal, this.#elections, ttl =>
      this.#tryAcquireTraced(key, 'lead', ttl, true, undefined),
    )
  }

  // Called when the application stops its features: a replica that does not lead by now never will.
  [kWithdraw](): void {
    this.#withdrawal.abort()
  }

  #tryAcquireTraced(
    key: string,
    mode: AcquireMode,
    ttl: Duration,
    renew: boolean,
    signal: AbortSignal | undefined,
  ): Promise<Lock | undefined> {
    return traced(
      acquireChannel,
      () => this.#acquireContext(key, mode, ttl, 0),
      async ctx => {
        const lock = await this.#tryAcquire(key, mode, ttl, renew, this.#held, signal, ctx)

        return typeof lock === 'string' ? undefined : lock
      },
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

    const refused = `Cannot acquire lock ${JSON.stringify(key)}`
    requireTTL(key, ttl)
    requireDuration('wait', wait, refused, '{ wait: 5 * Second }')
    requireDuration('retryDelay', retryDelay, refused, '{ retryDelay: 100 * Millisecond }')

    return traced(
      acquireChannel,
      () => this.#acquireContext(key, 'wait', ttl, wait, parent),
      ctx => this.#acquire(key, ttl, wait, options, ctx),
    )
  }

  get #disposed(): boolean {
    return this.#disposal.signal.aborted
  }

  // The lock joins `live`, which disposal settles.
  async #tryAcquire(
    key: string,
    mode: AcquireMode,
    ttl: Duration,
    renew: boolean,
    live: Set<HeldLock> | undefined,
    signal: AbortSignal | undefined,
    ctx: Writable<AcquireContext> | undefined,
  ): Promise<HeldLock | NotAcquired> {
    const started = this.#clock.now()

    if (this.#disposed) {
      this.#settleAcquire(ctx, key, 'aborted', 0, started)
      return 'shutdown'
    }

    let lock: HeldLock | NotAcquired
    try {
      lock = await this.#attempt(key, mode, ttl, signal, 1, renew, live)
    } catch (error) {
      this.#settleAcquire(ctx, key, signal?.aborted === true ? 'aborted' : 'error', 1, started)
      throw error
    }

    if (typeof lock === 'string') {
      this.#settleAcquire(ctx, key, lock === 'shutdown' ? 'aborted' : 'held', 1, started)
      return lock
    }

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
    const started = this.#clock.now()
    const deadline = started + wait
    const tally = { attempts: 0 }

    let lock: HeldLock | NotAcquired
    try {
      lock = await this.#retry(key, ttl, deadline, retryDelay, options.renew !== false, options.signal, tally)
    } catch (error) {
      this.#settleAcquire(ctx, key, options.signal?.aborted === true ? 'aborted' : 'error', tally.attempts, started)
      throw error
    }

    if (typeof lock === 'string') {
      this.#settleAcquire(ctx, key, lock === 'shutdown' ? 'aborted' : 'timeout', tally.attempts, started)
      throw new ErrLockNotAcquired(key, wait, lock)
    }

    this.#settleAcquire(ctx, key, 'acquired', tally.attempts, started, lock)

    return lock
  }

  // Attempts until the key is taken, the deadline passes, which is `taken`, or the service is disposed. Counts into
  // `tally` so a caller that sees it throw still knows how many attempts were made.
  async #retry(
    key: string,
    ttl: Duration,
    deadline: number,
    retryDelay: Duration,
    renew: boolean,
    signal: AbortSignal | undefined,
    tally: { attempts: number },
  ): Promise<HeldLock | NotAcquired> {
    const longest = Math.max(retryDelay, MAX_RETRY_DELAY)
    const waiter: Waiter = { wake: undefined }
    let pause = retryDelay

    try {
      while (!this.#disposed) {
        signal?.throwIfAborted()

        tally.attempts += 1
        const lock = await this.#attempt(key, 'wait', ttl, signal, tally.attempts, renew, this.#held)
        if (lock !== 'taken') {
          return lock
        }

        const now = this.#clock.now()
        if (now >= deadline) {
          return 'taken'
        }

        // Adding it again after a later attempt leaves it where it is: the caller keeps its place.
        const waiters = this.#waiters.get(key) ?? new Set<Waiter>()
        this.#waiters.set(key, waiters.add(waiter))
        await sleep(
          this.#clock,
          Math.min(jittered(pause, this.options.retryJitter), deadline - now, MAX_TIMER_DELAY),
          waiter,
          this.#disposal.signal,
          signal,
        )
        pause = Math.min(pause * 2, longest)
      }

      return 'shutdown'
    } finally {
      const waiters = this.#waiters.get(key)
      waiters?.delete(waiter)
      if (waiters?.size === 0) {
        this.#waiters.delete(key)
      }
    }
  }

  // The one place the backend is asked for a key.
  async #attempt(
    key: string,
    mode: AcquireMode,
    ttl: Duration,
    signal: AbortSignal | undefined,
    attempt: number,
    renew: boolean,
    live: Set<HeldLock> | undefined,
  ): Promise<HeldLock | NotAcquired> {
    let lease: LockLease | undefined
    try {
      lease = await backendCall(
        this.#clock,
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

    if (lease !== undefined && this.#disposed) {
      // Granted while the service was being disposed: nobody would release it.
      await this.#handBack(key, lease)
      return 'shutdown'
    }

    if (lease !== undefined && this.#clock.now() >= lease.expiresAt) {
      // Granted after its lease ran out here: another holder may already have the key, so the caller must not start
      // on it. Handed back, and counted as an attempt that found the key held.
      this.log.warn({ key, ttlMs: ttl, operation: 'acquire' }, 'lock granted after its lease ran out')
      await this.#handBack(key, lease)
      lease = undefined
    }

    if (lease === undefined) {
      this.log.trace({ key, attempt }, 'lock contended')
      // A follower finds the key held for as long as the election is healthy: its acquire event says so.
      if (mode !== 'lead') {
        publishContended(() => ({ service: this, key, attempt }))
      }
      return 'taken'
    }

    // Made here, with nothing awaited since the disposal check: a lock made any later could miss it.
    return new HeldLock(this, this.#clock, lease, ttl, renew, live, () => this.#wake(key))
  }

  // Ends the pause of one caller waiting for `key`: a lock on it was released here, or its lease was lost. One whose
  // attempt is on the wire is passed over.
  #wake(key: string): void {
    for (const { wake } of this.#waiters.get(key) ?? []) {
      if (wake !== undefined) {
        wake()
        return
      }
    }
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
    const call = backendCall(this.#clock, 'release', key, this.options.backendTimeout, undefined, () =>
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
      const ended = this.#clock.now()
      // What the action did is what the caller asked about, its result or its failure. A release that fails was logged.
      await lock.release().catch(() => undefined)
      settleHold(ctx, lock, ended)
    }
  }

  async #once<T>(
    key: string,
    fn: (lock: Lock) => T | Promise<T>,
    ttl: Duration,
    options: OnceOptions,
    ctx: Writable<OnceContext> | undefined,
  ): Promise<OnceResult<T>> {
    const renew = options.renew === true

    let lock: HeldLock | NotAcquired
    try {
      lock = await traced(
        acquireChannel,
        () => this.#acquireContext(key, 'once', ttl, 0, ctx),
        // Only a window that renews has anything for disposal to stop.
        actx => this.#tryAcquire(key, 'once', ttl, renew, renew ? this.#windows : undefined, options.signal, actx),
      )
    } catch (error) {
      this.#settleOnce(ctx, key, 'failed')
      throw error
    }

    if (lock === 'shutdown') {
      // Not `{ executed: false }`: that says another caller has the work, and nobody does.
      this.#settleOnce(ctx, key, 'failed')
      throw new ErrLockNotAcquired(key, 0, lock)
    }

    if (lock === 'taken') {
      this.#settleOnce(ctx, key, 'skipped')
      return { executed: false }
    }

    let result: T
    try {
      result = await fn(lock)
    } catch (error) {
      const keep = options.releaseOnError === false
      // A release reports a lapse of its own; only a key left standing needs this call to say so.
      const warn = keep && lock.lapsedUnreported

      if (keep) {
        lock.leave()
      } else {
        await lock.release().catch(() => undefined)
      }

      this.#settleOnce(ctx, key, 'failed', lock, lock.lapsed, warn)
      throw error
    }

    const lapsed = lock.lapsed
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
    const waited = this.#clock.now() - started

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

function requireKey(key: string): void {
  if (key === '') {
    throw new ErrDistLockConfiguration(
      errMessage('Cannot acquire a lock: the key is empty')
        .solutions('Pass a key that names what the lock protects, such as "orders:rebuild"')
        .reference('@caffeinejs/distlock', ErrDistLockConfiguration)
        .build(),
    )
  }
}

function requireTTL(key: string, ttl: Duration): void {
  requireDuration('ttl', ttl, `Cannot acquire lock ${JSON.stringify(key)}`, '{ ttl: 30 * Second }')
}

function settleHold(ctx: Writable<WithLockContext> | undefined, lock: HeldLock, now: number): void {
  if (ctx !== undefined) {
    ctx.held = now - lock.acquiredAt
    ctx.lapsed = lock.lapsed
  }
}

function jittered(delayMs: number, jitter: number): number {
  return jitter <= 0 ? delayMs : delayMs + Math.random() * delayMs * jitter
}
