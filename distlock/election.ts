import { MAX_TIMER_DELAY, type Duration } from '@caffeinejs/std/duration'

import { publishLeadershipAcquired, publishLeadershipLost } from './_channels.js'
import { sleep } from './_sleep.js'
import type { LockClock } from './clock.js'
import type { CaffeineDistLock, Lock } from './distlock.js'
import { ErrLockLost } from './errors.js'

/** How one {@link DistLock.lead} call behaves. */
export interface LeadOptions {
  /**
   * How long the lease is good for without a renewal: how soon another replica can lead after this one stops renewing.
   * A replica that does not lead tries for the key about every third of it. Falls back to the configured `ttl`.
   */
  ttl?: Duration

  /**
   * Called when this replica becomes the leader, with the lock it leads under. Not awaited. When it throws or rejects,
   * the failure is logged and the lock released, so that another replica can lead.
   */
  onAcquired?: (lock: Lock) => unknown

  /**
   * Called when this replica stops leading, with the lock it led under: the lease was lost, the lock was released, the
   * election was stopped or the lock service was disposed. Not awaited, so a slow one can still run when `onAcquired` is
   * called again. A failure is logged.
   */
  onLost?: (lock: Lock) => unknown
}

/** One replica's part in a leader election, from {@link DistLock.lead}. */
export interface Election {
  /**
   * The lock this replica leads under, or `undefined` while it does not lead.
   *
   * It lasts as long as the leadership, so a listener that each run of a job adds to `lock.signal` stays until the job
   * removes it.
   */
  readonly lock: Lock | undefined

  /**
   * Leaves the election, and releases the key when this replica leads. Stopping twice is harmless.
   *
   * It waits for the backend to answer the attempt or the release this election has under way, for at most twice
   * `backendTimeout`, but not for a release the holder of `lock` started itself. It never rejects: a release that fails
   * is logged, and its key is left to its lease.
   */
  stop(): Promise<void>
}

// Keys the method the `distlock` feature calls when the application stops its features. Not exported from the package.
export const kWithdraw = Symbol('caffeine.distlock.withdraw')

export class LeaseElection implements Election {
  readonly #service: CaffeineDistLock
  readonly #clock: LockClock
  readonly #key: string
  readonly #options: LeadOptions
  readonly #ttl: Duration
  // Aborts when the lock service takes part in no more elections. A leader keeps its lock.
  readonly #withdrawal: AbortSignal
  // The elections of this lock service that were not stopped.
  readonly #live: Set<LeaseElection>
  readonly #attempt: (ttl: Duration) => Promise<Lock | undefined>
  readonly #stopping = new AbortController()
  // Settles once this election makes no more attempts and has released what it held. Never rejects.
  readonly #ended: Promise<void>

  #lock: Lock | undefined
  // The last release this election sent. Never rejects.
  #released: Promise<unknown> | undefined

  constructor(
    service: CaffeineDistLock,
    clock: LockClock,
    key: string,
    options: LeadOptions,
    withdrawal: AbortSignal,
    live: Set<LeaseElection>,
    attempt: (ttl: Duration) => Promise<Lock | undefined>,
  ) {
    this.#service = service
    this.#clock = clock
    this.#key = key
    this.#options = options
    this.#ttl = options.ttl ?? service.options.ttl
    this.#withdrawal = withdrawal
    this.#live = live
    this.#attempt = attempt

    if ([...live].some(election => election.#key === key)) {
      service.log.warn({ key }, 'lock election already running for this key')
    }

    live.add(this)
    this.#ended = this.#campaign()
  }

  get lock(): Lock | undefined {
    return this.#lock?.lost === false ? this.#lock : undefined
  }

  stop(): Promise<void> {
    this.#live.delete(this)
    this.#stopping.abort()

    if (this.#lock !== undefined) {
      this.#release(this.#lock)
    }

    return this.#ended
  }

  // Whether this election may take the key no more.
  get #over(): boolean {
    return this.#stopping.signal.aborted || this.#withdrawal.aborted
  }

  async #campaign(): Promise<void> {
    const pause = Math.min(MAX_TIMER_DELAY, Math.max(1, Math.floor(this.#ttl / 3)))

    while (!this.#over) {
      // Without a signal: a key granted while this election stops has to come back here to be released. A failure was
      // logged by the service, and the next attempt is the answer to it.
      const lock = await this.#attempt(this.#ttl).catch(() => undefined)

      if (lock !== undefined) {
        if (this.#over || lock.lost) {
          this.#release(lock)
        } else {
          await this.#lead(lock)
        }

        await this.#released
      }

      await sleep(this.#clock, pause, undefined, this.#stopping.signal, this.#withdrawal)
    }
  }

  // Resolves when this replica stops leading, whatever ended it: the lock's signal aborts on a loss, on a release and at
  // disposal alike.
  #lead(lock: Lock): Promise<void> {
    this.#lock = lock

    return new Promise(resolve => {
      // Added before `onAcquired` runs, which may release the lock.
      lock.signal.addEventListener(
        'abort',
        () => {
          this.#lock = undefined
          publishLeadershipLost(() => ({
            service: this.#service,
            key: this.#key,
            leaseID: lock.leaseID,
            fencingToken: lock.fencingToken,
            reason: lock.signal.reason instanceof ErrLockLost ? lock.signal.reason.reason : 'released',
          }))
          void this.#call('onLost', lock)
          resolve()
        },
        { once: true },
      )

      publishLeadershipAcquired(() => ({
        service: this.#service,
        key: this.#key,
        leaseID: lock.leaseID,
        fencingToken: lock.fencingToken,
      }))
      void this.#call('onAcquired', lock)
    })
  }

  // Never rejects: it runs inside an abort listener, where a throw would be an uncaught exception.
  async #call(callback: 'onAcquired' | 'onLost', lock: Lock): Promise<void> {
    try {
      await this.#options[callback]?.(lock)
    } catch (error) {
      this.#service.log.warn(
        { err: error, key: this.#key, leaseID: lock.leaseID, callback },
        'lock election callback failed',
      )

      // A lock already released or lost has nothing to give back, and a second release would replace the one `stop()`
      // waits for.
      if (callback === 'onAcquired' && this.#lock === lock) {
        this.#release(lock)
      }
    }
  }

  #release(lock: Lock): void {
    // A failure was logged by the lock.
    this.#released = lock.release().catch(() => undefined)
  }
}
