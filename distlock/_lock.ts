import type { Logger } from '@caffeinejs/application/logger'
import { MAX_TIMER_DELAY, type Duration } from '@caffeinejs/std/duration'

import { backendCall } from './_backend_call.js'
import { extendChannel, publishLost, releaseChannel, traced, type Writable } from './_channels.js'
import { requireDuration } from './_durations.js'
import type { DistLockBackend, LockLease } from './backend.js'
import type { LockClock } from './clock.js'
import type { DistLock, Lock } from './distlock.js'
import { ErrLockBackendTimeout, ErrLockLost } from './errors.js'
import type { ExtendContext, LostReason, ReleaseContext, WithLockContext } from './observability/channels.js'
import type { DistLockOptions } from './options.js'

// What a lock needs from the service that handed it out. Declared here, over a type-only import, so the two
// modules share no runtime dependency. It extends `DistLock` because every context a lock publishes names the
// service it came from, and the host is what the lock hands over as `service`.
export interface LockHost extends DistLock {
  readonly backend: DistLockBackend
  readonly options: DistLockOptions
  readonly log: Logger
}

// Process-wide rather than per service, so a lease ID is unique across every lock service in the process.
let nextLeaseID = 0

export class HeldLock implements Lock {
  readonly key: string
  readonly leaseID: number
  readonly fencingToken: number
  readonly acquiredAt: number
  readonly signal: AbortSignal

  // The `withLock` call holding this lock, set by the service once the key is taken, so the release publishes
  // where it ran.
  within: WithLockContext | undefined

  readonly #host: LockHost
  readonly #clock: LockClock
  // The service's locks to settle at disposal, or none. This one leaves it once released, left or lost, after the
  // extension on the wire.
  readonly #live: Set<HeldLock> | undefined
  readonly #controller = new AbortController()
  // Tells the service the key may be free: after a release got its answer, or when the lease is lost.
  readonly #freed: () => void

  #ttl: Duration
  #lease: LockLease
  // The hold is over by this side's choice: released, or left standing by `once`.
  #ended = false
  // Whether the lease had already run out when the hold ended.
  #ranOut = false
  // Set once, when the loss is announced.
  #lost = false
  #renews: boolean
  // One timer does both jobs: the next renewal while the lock renews, the lease's deadline otherwise.
  #timer: unknown
  // The extension on the wire, renewal or explicit. It resolves when the backend answers or fails, or when its caller
  // stops waiting, and never rejects. The next extension is sent only after it.
  #extension: Promise<void> | undefined

  constructor(
    host: LockHost,
    clock: LockClock,
    lease: LockLease,
    ttl: Duration,
    renew: boolean,
    live: Set<HeldLock> | undefined,
    freed: () => void,
  ) {
    this.key = lease.key
    this.leaseID = ++nextLeaseID
    this.fencingToken = lease.fencingToken
    this.acquiredAt = clock.now()
    this.signal = this.#controller.signal
    this.#host = host
    this.#clock = clock
    this.#live = live
    this.#freed = freed
    this.#lease = lease
    this.#ttl = ttl
    this.#renews = renew

    live?.add(this)
    this.#arm()
  }

  get holderID(): string {
    return this.#lease.holderID
  }

  get expiresAt(): number {
    return this.#lease.expiresAt
  }

  get lost(): boolean {
    return this.#ended || this.#lost || this.#clock.now() >= this.#lease.expiresAt
  }

  // Whether the lease was gone before the hold ended: it ran out, or the backend refused to extend it or no longer had
  // it at the release. Unlike `lost`, a release in time does not count.
  get lapsed(): boolean {
    return this.#lost || (this.#ended ? this.#ranOut : this.#clock.now() >= this.#lease.expiresAt)
  }

  // Whether the lease is gone for a reason nobody has reported yet: it lapsed by the clock and the timer has not
  // run, which takes an event loop blocked past the deadline.
  get lapsedUnreported(): boolean {
    return !this.#lost && this.lapsed
  }

  async extend(ttl?: Duration): Promise<boolean> {
    if (ttl !== undefined) {
      requireDuration('ttl', ttl, `Cannot extend lock ${JSON.stringify(this.key)}`, 'lock.extend(30 * Second)')
    }

    if (this.#ended || this.#lost) {
      return false
    }

    // `#send` arms the timer for the new deadline and pace once the extension lands.
    return traced(
      extendChannel,
      () => this.#extendContext(ttl ?? this.#ttl, false),
      ctx => this.#bounded(this.#host.options.backendTimeout, signal => this.#extendWhenFree(ttl, signal, ctx), ctx),
    )
  }

  async release(): Promise<boolean> {
    if (this.#ended) {
      return false
    }

    this.#end()

    // An extension on the wire is waited for until it is answered or times out. One that lands after the release changes
    // nothing: the key is no longer this holder's.
    await this.settled()

    const freed = await traced(
      releaseChannel,
      (): Writable<ReleaseContext> => ({
        service: this.#host,
        key: this.key,
        leaseID: this.leaseID,
        parent: this.within,
      }),
      ctx => this.#releaseLease(ctx),
    ).catch((error: unknown) => {
      // Logged and on the event by now. Of a lock whose loss was announced it would only hide why the work stopped.
      if (this.#lost) {
        return false
      }

      throw error
    })

    // A lock whose loss was announced already said the key may be free.
    if (!this.#lost) {
      this.#freed()
    }

    return freed
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.release()
  }

  // Ends the hold and leaves the key standing: what `once` does with its window.
  leave(): void {
    this.#end()
  }

  // Stops renewing without touching the key: what disposal does with a `once` window. The timer stays on the deadline,
  // so a holder still at work is told when the lease runs out.
  stopRenewal(): void {
    this.#renews = false
    this.#detach()
    this.#arm()
  }

  // Resolves once the extension on the wire is answered or times out. Never rejects. An extension that already reached
  // the backend cannot be called back, so disposal waits for it rather than leaving a write behind.
  settled(): Promise<void> {
    return this.#extension ?? Promise.resolve()
  }

  #end(): void {
    if (!this.#ended) {
      this.#ranOut = this.#clock.now() >= this.#lease.expiresAt
    }

    this.#ended = true
    this.#stop()
    this.#controller.abort()
  }

  #stop(): void {
    this.#renews = false

    if (this.#timer !== undefined) {
      this.#clock.clearTimeout(this.#timer)
      this.#timer = undefined
    }

    this.#detach()
  }

  // Out of the set the service waits on at disposal, once the extension on the wire is answered or times out. One that
  // never answers does not keep the lock in there.
  #detach(): void {
    const live = this.#live

    if (live !== undefined) {
      void this.settled().then(() => live.delete(this))
    }
  }

  // A third of the lease between renewals, so two may fail before it lapses.
  get #every(): Duration {
    return Math.max(1, Math.floor(this.#ttl / 3))
  }

  #arm(): void {
    if (this.#timer !== undefined) {
      this.#clock.clearTimeout(this.#timer)
      this.#timer = undefined
    }

    if (this.#ended || this.#lost) {
      return
    }

    const remaining = this.#lease.expiresAt - this.#clock.now()
    let delay = remaining

    if (this.#renews) {
      // With an extension on the wire the timer only watches: the next beat, or the deadline when that comes first.
      const every = this.#every
      delay = this.#extension === undefined ? Math.min(every, remaining - every) : Math.min(every, remaining)
    }

    // Clamped to what a timer can wait. A tick that comes before the deadline announces nothing and arms the timer again.
    this.#timer = this.#clock.setTimeout(() => this.#tick(), Math.min(MAX_TIMER_DELAY, Math.max(1, delay)))
  }

  #tick(): void {
    this.#timer = undefined

    if (this.#clock.now() >= this.#lease.expiresAt) {
      this.#lose('lapsed', false)
      return
    }

    // One extension at a time: an explicit one still waiting for its answer takes this beat. A renewal does not: it is
    // given up by the next one.
    if (this.#renews && this.#extension === undefined) {
      void this.#renew()
    }

    // After `#renew`: when a renewal's limit and the next beat fall together, the timer set first frees the way.
    this.#arm()
  }

  // Resolves whether the lease was renewed, and never rejects. A renewal the backend failed leaves the lease as it
  // was: the timer already armed tries again, or announces the lapse at the deadline.
  #renew(): Promise<boolean> {
    const ttl = this.#ttl
    // Never past the next beat, which one that nobody answers would otherwise hold back.
    const limit = Math.min(this.#host.options.backendTimeout, this.#every)

    return traced(
      extendChannel,
      () => this.#extendContext(ttl, true),
      ctx => this.#bounded(limit, signal => this.#send(ttl, true, signal, ctx), ctx),
    ).catch(() => false)
  }

  // Bounds one extension by `limit`. A timeout is the extension's failure for its caller, and lets the next one go; the
  // answer still counts when it comes.
  #bounded(
    limit: Duration,
    call: (signal: AbortSignal) => Promise<boolean>,
    ctx: Writable<ExtendContext> | undefined,
  ): Promise<boolean> {
    return backendCall(this.#clock, 'extend', this.key, limit, undefined, call).catch((error: unknown) => {
      if (error instanceof ErrLockBackendTimeout) {
        this.#host.log.warn(
          { err: error, key: this.key, leaseID: this.leaseID, operation: 'extend' },
          'lock backend failed',
        )

        if (ctx !== undefined) {
          ctx.outcome = 'error'
        }
      }

      throw error
    })
  }

  // Waits for the extension on the wire, then sends this one. One whose caller stopped waiting never sends.
  async #extendWhenFree(
    ttl: Duration | undefined,
    signal: AbortSignal,
    ctx: Writable<ExtendContext> | undefined,
  ): Promise<boolean> {
    while (this.#extension !== undefined) {
      await this.#extension
    }

    signal.throwIfAborted()

    // The lock was released, left or lost while this one waited: it no longer protects the work, which is what
    // `lost` reports.
    if (this.#ended || this.#lost) {
      if (ctx !== undefined) {
        ctx.outcome = 'lost'
      }

      return false
    }

    // Read now, not when queued: an extend queued before it may have changed the lease's duration.
    const span = ttl ?? this.#ttl
    if (ctx !== undefined) {
      ctx.ttl = span
    }

    return this.#send(span, false, signal, ctx)
  }

  // Sends one extension and holds the slot until the backend answers or fails, or until `signal` aborts: a call nobody
  // answers does not hold back the next one. Sets `#extension` before its first await, so a caller that arms the timer
  // or releases right after sees it on the wire.
  #send(
    ttl: Duration,
    renewal: boolean,
    signal: AbortSignal,
    ctx: Writable<ExtendContext> | undefined,
  ): Promise<boolean> {
    const { promise: slot, resolve } = Promise.withResolvers<void>()
    const free = (): void => {
      if (this.#extension === slot) {
        this.#extension = undefined
      }
      resolve()
    }

    const sent = this.#extendLease(ttl, renewal, signal, ctx)
    this.#extension = slot
    signal.addEventListener('abort', free, { once: true })
    void sent.then(extended => {
      free()
      // Only an extension that landed in time arms the timer again, for its new deadline. After a failure or a late answer
      // the timer `#tick` or the caller left armed keeps the pace: armed for an older deadline, it finds the later one
      // when it fires.
      if (extended && !signal.aborted) {
        this.#arm()
      }
    }, free)

    return sent
  }

  #extendContext(ttl: Duration, renewal: boolean): Writable<ExtendContext> {
    return { service: this.#host, key: this.key, leaseID: this.leaseID, ttl, renewal }
  }

  // Every state change an extension makes happens here, before the promise settles, so a subscriber reading the
  // lock at `asyncEnd` sees it as it now is. `signal` has aborted when the caller stopped waiting: the answer still
  // changes the lock, but the traced call already ended, so its context is left alone.
  async #extendLease(
    ttl: Duration,
    renewal: boolean,
    signal: AbortSignal,
    ctx: Writable<ExtendContext> | undefined,
  ): Promise<boolean> {
    let expiresAt: number | undefined
    try {
      expiresAt = await this.#host.backend.extend(this.#lease, ttl)
    } catch (error) {
      this.#host.log.warn(
        { err: error, key: this.key, leaseID: this.leaseID, operation: 'extend' },
        'lock backend failed',
      )

      if (ctx !== undefined && !signal.aborted) {
        ctx.outcome = 'error'
      }

      // The lease is left as it was. An explicit extend lets its caller decide; a renewal is tried again at the next
      // beat.
      throw error
    }

    const late = signal.aborted

    if (expiresAt === undefined) {
      if (ctx !== undefined && !late) {
        ctx.outcome = 'lost'
      }

      // Released or left while the call was on the wire: the key is gone because this side gave it up.
      if (!this.#ended) {
        this.#lose('taken', renewal)
      }

      return false
    }

    // The later of the two: a late answer can come after the one of an extension sent later. Member by member, not
    // spread: a backend's lease can have getters, which a spread leaves behind.
    const { key, holderID, fencingToken } = this.#lease
    this.#lease = { key, holderID, fencingToken, expiresAt: Math.max(this.#lease.expiresAt, expiresAt) }

    // Every renewal from here on runs on what an explicit extend asked for. A renewal leaves it alone: one
    // that left before an explicit extend landed would otherwise put the old duration back.
    if (!renewal) {
      this.#ttl = ttl
    }

    if (ctx !== undefined && !late) {
      ctx.outcome = 'extended'
      ctx.expiresAt = this.#lease.expiresAt
    }

    this.#host.log.debug({ key: this.key, leaseID: this.leaseID, ttlMs: ttl, renewal, late }, 'lock extended')

    // Not when the loss was announced while this call was on the wire: the holder was told to stop, and a late
    // answer does not take that back.
    return !this.#lost
  }

  #lose(reason: LostReason, renewal: boolean): void {
    // The first report stands: an answer that comes after it has nothing to add.
    if (this.#lost) {
      return
    }

    this.#lost = true
    this.#stop()
    // Before anything is published, so a listener that releases the lock cannot put its own reason on the signal.
    this.#controller.abort(new ErrLockLost(this.key, this.fencingToken, reason))

    const fields = { key: this.key, leaseID: this.leaseID, fencingToken: this.fencingToken, reason, renewal }
    this.#host.log.warn(fields, 'lock lease lost')
    publishLost(() => ({ service: this.#host, ...fields }))
    this.#freed()
  }

  async #releaseLease(ctx: Writable<ReleaseContext> | undefined): Promise<boolean> {
    const held = this.#clock.now() - this.acquiredAt
    const lapsed = this.#lost || this.#clock.now() >= this.#lease.expiresAt

    if (ctx !== undefined) {
      ctx.held = held
      ctx.lapsed = lapsed
    }

    let freed: boolean
    try {
      // Sent even when the lease looks lapsed by the local clock: the backend compares holder ids, so it is the
      // one that decides, and a release that arrives late is a no-op rather than a key taken from its new
      // holder.
      freed = await backendCall(this.#clock, 'release', this.key, this.#host.options.backendTimeout, undefined, () =>
        this.#host.backend.release(this.#lease),
      )
    } catch (error) {
      this.#host.log.warn(
        { err: error, key: this.key, leaseID: this.leaseID, operation: 'release' },
        'lock backend failed',
      )
      throw error
    }

    // After the answer: a loss wakes a caller waiting for the key.
    if (lapsed || !freed) {
      this.#lose(lapsed ? 'lapsed' : 'taken', false)
    }

    if (ctx !== undefined) {
      ctx.lapsed = this.#lost
    }

    this.#host.log.debug({ key: this.key, leaseID: this.leaseID, heldMs: held, lapsed: this.#lost }, 'lock released')

    return freed
  }
}
