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
   * platform's `AbortError` when the lock is released, by its holder or when the lock service is disposed. Pass it to
   * the calls the critical section makes.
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
   * duration when the extension is sent: the one it was acquired with, or that of the explicit extend that landed last.
   * To give the key up early, `release()` it.
   *
   * Waits for an extension already on the wire to be answered or to time out before it sends.
   *
   * `false` means the lock was already `lost`, so whatever the critical section is doing is no longer
   * protected.
   *
   * @throws ErrDistLockConfiguration when `ttl` is not a finite duration above 0.
   * @throws ErrLockBackendTimeout when no answer comes within `backendTimeout`, waiting included. The extension may
   *   still land; when it does, the lock applies it.
   */
  extend(ttl?: Duration): Promise<boolean>

  /**
   * Releases the key while this holder still has it. After a lost lease the backend decides: a key another holder
   * took is left alone. Does nothing once the `once` action this lock was handed to has ended. Releasing twice is
   * harmless.
   *
   * It resolves `true` when this call freed the key, and `false` otherwise: the lease had been lost, the lock was
   * released already, or the `once` action it was handed to has ended. A loss that the release is the first to find is
   * reported as a `lost` event.
   *
   * Once `signal` has aborted with `ErrLockLost`, a release that the backend fails or does not answer resolves `false`
   * as well, and the failure is logged, so that it does not hide the loss.
   *
   * @throws ErrLockBackendTimeout when the backend does not answer within `backendTimeout`, unless `signal` had already
   *   aborted with `ErrLockLost`. The key may or may not have been released.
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

  /**
   * How long `acquire` keeps retrying before it gives up. `0` makes it a single attempt, and a negative one is refused:
   * write a wait computed from a deadline as `Math.max(0, deadline - Date.now())`.
   */
  wait?: Duration

  /**
   * How long to pause before the second attempt, before jitter. The pause doubles after each attempt that finds the key
   * held, up to 1 second; a longer `retryDelay` is the pause throughout.
   */
  retryDelay?: Duration

  /**
   * Renews the lease in the background for as long as the lock is held, every third of `ttl`. On by default, so a
   * lock that is never released keeps its key until the lock service is disposed or the process dies.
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
   * One attempt. `undefined` when the key is held by someone else, when the backend granted it only after its lease had
   * run out, in which case the service tries to hand the key back, or once the lock service is disposed.
   *
   * It takes at most one `backendTimeout`, and one more when the backend grants a key the service hands back: one
   * whose lease had run out, with an invalid fencing token, or granted while the service was being disposed.
   *
   * @throws ErrDistLockConfiguration when the key is empty, or `ttl` is not a finite duration above 0.
   * @throws ErrLockFencingToken when the backend grants the key with a fencing token that is not a positive safe
   *   integer.
   * @throws ErrLockBackendTimeout when the backend does not answer within `backendTimeout`.
   */
  tryAcquire(key: string, options?: AcquireOptions): Promise<Lock | undefined>

  /**
   * Retries until the key is taken. When a lock on the same key is released by this service, once the backend has
   * answered, or loses its lease, one waiting caller tries again at once: the one that has waited longest among those in
   * a pause. The others try again after their own pauses.
   *
   * It takes at most `wait` and one `backendTimeout`, and one more when the backend grants a key the service hands
   * back: one whose lease had run out, with an invalid fencing token, or granted while the service was being disposed.
   *
   * @throws ErrDistLockConfiguration when the key is empty, `ttl` is not a finite duration above 0, `wait` or
   *   `retryDelay` is negative or not finite, or `retryDelay` is longer than a timer can wait.
   * @throws ErrLockNotAcquired when the `wait` budget runs out, or once the lock service is disposed: its `reason` says
   *   which. When `signal` aborts, it rejects with whatever `signal` aborted with.
   * @throws ErrLockFencingToken when the backend grants the key with a fencing token that is not a positive safe
   *   integer.
   * @throws ErrLockBackendTimeout when the backend does not answer an attempt within `backendTimeout`. An attempt that
   *   times out or fails is not retried.
   */
  acquire(key: string, options?: AcquireOptions): Promise<Lock>

  /**
   * Acquires the key, runs the action, and releases in a `finally`, on success and on throw alike. A release that
   * fails is logged and does not change what the call resolves or rejects with, and neither does one that finds the key
   * gone, which is reported as a `lost` event.
   *
   * @throws ErrDistLockConfiguration when the key is empty, `ttl` is not a finite duration above 0, `wait` or
   *   `retryDelay` is negative or not finite, or `retryDelay` is longer than a timer can wait.
   * @throws ErrLockNotAcquired when the `wait` budget runs out, or once the lock service is disposed: its `reason` says
   *   which.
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
   * @throws ErrDistLockConfiguration when the key is empty, or `ttl` is not a finite duration above 0.
   * @throws ErrLockNotAcquired once the lock service is disposed, without running the action.
   * @throws ErrLockBackendTimeout when the backend does not answer within `backendTimeout`.
   */
  once<T>(key: string, fn: (lock: Lock) => T | Promise<T>, options?: OnceOptions): Promise<OnceResult<T>>

  /**
   * Takes part in the election of one leader for `key` among the replicas that call this with it. The leader holds the
   * key, renewed, until its lease is lost or its lock is released; the others keep trying to take it. A leader that lost
   * the key tries again too.
   *
   * It returns at once, before the first attempt is answered. A backend that fails is logged and tried again.
   *
   * A replica that does not lead stops trying before a running application destroys its components. In one that `run()`
   * had not finished starting, that happens only when the lock service is disposed, so a component calls
   * {@link Election.stop} as it is destroyed. Disposal also releases the key of the one that leads.
   *
   * Name `key` after the role, such as `"reports:hourly"`, not after an item: it is held or tried for until the election
   * ends. Call this once for each key and share the election: two calls in one process compete like two replicas, and
   * the second on one lock service logs a warning.
   *
   * @throws ErrDistLockConfiguration when the key is empty, or `ttl` is not a finite duration above 0.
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

/**
 * The key of an instance's lock service, the unnamed instance's when left out: `@Injectable([IDistLock('reports')])`,
 * for an `IDistLock` parameter.
 *
 * The unnamed instance is bound under `DistLock`, so `IDistLock()` and `DistLock` are one key.
 */
export function IDistLock(name: string = DEFAULT_INSTANCE): NamedToken<DistLock> {
  return name === DEFAULT_INSTANCE ? DistLock : token<DistLock>(Symbol.for(`@caffeinejs/distlock:dist-lock:${name}`))
}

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
   * Shuts the lock service down when the container is disposed. It grants nothing from here on, wakes the callers still
   * waiting for a key, and releases the locks held from `tryAcquire`, `acquire`, `withLock` and `lead`, whose signals
   * abort. It does not wait for work still running under one: another replica can take the key while that work goes on.
   *
   * A `once` window is left standing, or the next replica up would redo the work. It is no longer renewed, and an
   * action still running under it is told when its lease runs out: its signal aborts at the deadline.
   *
   * It waits for the releases it sends, for the extensions on the wire that have not timed out, and for the hand-backs
   * on the wire, for at most twice `backendTimeout`. It does not wait for a release a holder had already sent, nor for
   * an extension of a `once` window that does not renew. A release that fails is logged, and its key is left to its
   * lease.
   *
   * Once this resolves the service starts no write of its own, except to hand back a key the backend grants to an
   * attempt still on the wire. What a `once` action still running does goes out too: its own `extend()` or `release()`,
   * and the release that gives the key back when it throws. The listeners on {@link events} are removed last, so they
   * still hear about the releases it waited for.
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
