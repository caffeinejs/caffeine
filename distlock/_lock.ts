import type { Logger } from '@caffeinejs/application/logger'
import { MAX_TIMER_DELAY, type Duration } from '@caffeinejs/std/duration'

import { extendChannel, publishLost, releaseChannel, traced, type Writable } from './_channels.js'
import type { DistLockBackend, LockLease } from './backend.js'
import type { DistLock, Lock } from './distlock.js'
import { ErrLockLost } from './errors.js'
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
  // The locks the service waits on at disposal: this one is in it while it renews or has a renewal on the wire.
  readonly #renewing: Set<HeldLock> | undefined
  readonly #controller = new AbortController()

  #ttl: Duration
  #lease: LockLease
  // The hold is over by this side's choice: released, or left standing by `once`.
  #ended = false
  // Set once, when the loss is announced.
  #lost = false
  #renews: boolean
  // One timer does both jobs: the next renewal while the lock renews, the lease's deadline otherwise.
  #timer: ReturnType<typeof setTimeout> | undefined
  #renewal: Promise<void> | undefined

  constructor(host: LockHost, lease: LockLease, ttl: Duration, renewing: Set<HeldLock> | undefined) {
    this.key = lease.key
    this.leaseID = ++nextLeaseID
    this.fencingToken = lease.fencingToken
    this.acquiredAt = Date.now()
    this.signal = this.#controller.signal
    this.#host = host
    this.#renewing = renewing
    this.#lease = lease
    this.#ttl = ttl
    this.#renews = renewing !== undefined

    renewing?.add(this)
    this.#arm()
  }

  get holderID(): string {
    return this.#lease.holderID
  }

  get expiresAt(): number {
    return this.#lease.expiresAt
  }

  get lost(): boolean {
    return this.#ended || this.#lost || Date.now() >= this.#lease.expiresAt
  }

  // Whether the lease is gone for a reason nobody has reported yet: it lapsed by the clock and the timer has not
  // run, which takes an event loop blocked past the deadline.
  get lapsedUnreported(): boolean {
    return !this.#lost && Date.now() >= this.#lease.expiresAt
  }

  async extend(ttl?: Duration): Promise<boolean> {
    if (this.#ended || this.#lost) {
      return false
    }

    const span = ttl ?? this.#ttl

    const extended = await traced(
      extendChannel,
      () => this.#extendContext(span, false),
      ctx => this.#extendLease(span, false, ctx),
    )

    // The deadline moved, and so did the pace of renewal when `ttl` changed.
    if (extended) {
      this.#arm()
    }

    return extended
  }

  async release(): Promise<void> {
    if (this.#ended) {
      return
    }

    this.#end()

    // A renewal already on the wire has to land first, or its write outlives the release and the key stays
    // taken for another lease. Reading the lease afterwards is what makes that safe: it is the one the
    // renewal left behind.
    await this.settled()

    await traced(
      releaseChannel,
      (): Writable<ReleaseContext> => ({
        service: this.#host,
        key: this.key,
        leaseID: this.leaseID,
        parent: this.within,
      }),
      ctx => this.#releaseLease(ctx),
    )
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.release()
  }

  // Ends the hold and leaves the key standing: what `once` does with its window.
  leave(): void {
    this.#end()
  }

  // Stops renewing without touching the key: what shutdown calls. The timer stays on the deadline, so a holder still
  // at work is told when the lease runs out.
  stopRenewal(): void {
    this.#renews = false
    this.#detach()
    this.#arm()
  }

  // Resolves once no renewal is in flight. A renewal that already reached the backend cannot be called back,
  // so disposal waits for it rather than leaving a write behind.
  settled(): Promise<void> {
    return this.#renewal ?? Promise.resolve()
  }

  #end(): void {
    this.#ended = true
    this.#stop()
    this.#controller.abort()
  }

  #stop(): void {
    this.#renews = false

    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }

    this.#detach()
  }

  // Out of the set the service waits on at disposal, unless a renewal is still on the wire: that one is waited for.
  #detach(): void {
    if (this.#renewal === undefined) {
      this.#renewing?.delete(this)
    }
  }

  #arm(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }

    if (this.#ended || this.#lost) {
      return
    }

    const remaining = this.#lease.expiresAt - Date.now()
    let delay = remaining

    if (this.#renews) {
      // A third of the lease between renewals, so two may fail before it lapses. With one on the wire the timer only
      // watches: the next beat, or the deadline when that comes first.
      const every = Math.max(1, Math.floor(this.#ttl / 3))
      delay = this.#renewal === undefined ? Math.min(every, remaining - every) : Math.min(every, remaining)
    }

    // Clamped to what a timer can wait. A tick that comes before the deadline announces nothing and arms the timer again.
    this.#timer = setTimeout(() => this.#tick(), Math.min(MAX_TIMER_DELAY, Math.max(1, delay)))
    // Never the last thing keeping a process alive.
    this.#timer.unref?.()
  }

  #tick(): void {
    this.#timer = undefined

    if (Date.now() >= this.#lease.expiresAt) {
      this.#lose('lapsed', false)
      return
    }

    // One renewal at a time: a slow backend skips beats rather than piling them up.
    if (this.#renews && this.#renewal === undefined) {
      this.#renewal = this.#renew().then(renewed => {
        this.#renewal = undefined

        if (!this.#renews) {
          this.#detach()
        }

        // A confirmed renewal moved the deadline.
        if (renewed) {
          this.#arm()
        }
      })
    }

    this.#arm()
  }

  // Resolves whether the lease was renewed, and never rejects. A renewal the backend failed leaves the lease as it
  // was: the timer already armed tries again, or announces the lapse at the deadline.
  #renew(): Promise<boolean> {
    const ttl = this.#ttl

    return traced(
      extendChannel,
      () => this.#extendContext(ttl, true),
      ctx => this.#extendLease(ttl, true, ctx),
    ).catch(() => false)
  }

  #extendContext(ttl: Duration, renewal: boolean): Writable<ExtendContext> {
    return { service: this.#host, key: this.key, leaseID: this.leaseID, ttl, renewal }
  }

  // Every state change an extension makes happens here, before the promise settles, so a subscriber reading the
  // lock at `asyncEnd` sees it as it now is.
  async #extendLease(ttl: Duration, renewal: boolean, ctx: Writable<ExtendContext> | undefined): Promise<boolean> {
    let next: LockLease | undefined
    try {
      next = await this.#host.backend.extend(this.#lease, ttl)
    } catch (error) {
      this.#host.log.warn(
        { err: error, key: this.key, leaseID: this.leaseID, operation: 'extend' },
        'lock backend failed',
      )

      if (ctx !== undefined) {
        ctx.outcome = 'error'
      }

      // The lease is left as it was. An explicit extend lets its caller decide; a renewal is tried again at the next
      // beat.
      throw error
    }

    if (next === undefined) {
      if (ctx !== undefined) {
        ctx.outcome = 'lost'
      }

      this.#lose('taken', renewal)

      return false
    }

    // Assigned even when this lock was released or stopped mid-flight: a release waiting behind this
    // renewal has to send the lease the renewal left behind, not the one it superseded.
    this.#lease = next

    // Every renewal from here on runs on what an explicit extend asked for. A renewal leaves it alone: one
    // that left before an explicit extend landed would otherwise put the old duration back.
    if (!renewal) {
      this.#ttl = ttl
    }

    if (ctx !== undefined) {
      ctx.outcome = 'extended'
      ctx.expiresAt = next.expiresAt
    }

    this.#host.log.debug({ key: this.key, leaseID: this.leaseID, ttlMs: ttl, renewal }, 'lock extended')

    // Not when the loss was announced while this call was on the wire: the holder was told to stop, and a late
    // answer does not take that back. The lease above is kept, so a release sends the one the backend now holds.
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
  }

  async #releaseLease(ctx: Writable<ReleaseContext> | undefined): Promise<void> {
    const held = Date.now() - this.acquiredAt
    const lapsed = this.#lost || Date.now() >= this.#lease.expiresAt
    const unreported = this.lapsedUnreported

    if (ctx !== undefined) {
      ctx.held = held
      ctx.lapsed = lapsed
    }

    try {
      // Sent even when the lease looks lapsed by the local clock: the backend compares holder ids, so it is the
      // one that decides, and a release that arrives late is a no-op rather than a key taken from its new
      // holder.
      await this.#host.backend.release(this.#lease)
    } catch (error) {
      this.#host.log.warn(
        { err: error, key: this.key, leaseID: this.leaseID, operation: 'release' },
        'lock backend failed',
      )
      throw error
    }

    const fields = { key: this.key, leaseID: this.leaseID, heldMs: held }
    if (unreported) {
      this.#host.log.warn(fields, 'lock released after its lease lapsed')
    } else {
      this.#host.log.debug({ ...fields, lapsed }, 'lock released')
    }
  }
}
