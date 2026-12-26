import { type Duration, Millisecond, Second } from '@caffeinejs/std/duration'

import type { LockClock } from './clock.js'

/** The settings a lock service runs on, resolved. */
export interface DistLockOptions {
  /** How long a lease is good for when a call does not say. */
  ttl: Duration

  /** How long `acquire` spends retrying when a call does not say. */
  wait: Duration

  /**
   * How long to pause before the second attempt, before jitter. The pause doubles after each attempt that finds the key
   * held, up to 1 second; a longer `retryDelay` is the pause throughout.
   */
  retryDelay: Duration

  /**
   * The fraction of each pause added to it at random, between `0` and `1`.
   *
   * A lock is where retries synchronize: without jitter, waiters on the same schedule keep trying together.
   */
  retryJitter: number

  /**
   * The longest the lock service waits on one backend call: an acquisition attempt, an extension or a release. A
   * call that takes longer rejects with `ErrLockBackendTimeout`. A background renewal is given up at a third of the
   * lease when that is shorter; one that is given up is logged, and the next one goes out at its time.
   *
   * Keep it below a third of `ttl` when the work calls `lock.extend()` on a lock that renews, because no renewal goes
   * out while that call waits.
   */
  backendTimeout: Duration

  /** Where the service reads the time and schedules its timers. Defaults to the runtime's. */
  clock?: LockClock
}

export const DEFAULT_DIST_LOCK_OPTIONS: DistLockOptions = {
  ttl: 30 * Second,
  wait: 5 * Second,
  retryDelay: 100 * Millisecond,
  retryJitter: 0.5,
  backendTimeout: 5 * Second,
}

/**
 * What `DistLockBuilder.config` accepts. In a configuration tree a duration is written as text — `'30s'`,
 * `'1m'` — and a bare number such as `'30000'` is refused; an object handed to `config(...)`
 * from code gives a `Duration`, `30 * Second`.
 *
 * The backend is not here: it is an object with methods, and stays on the builder.
 */
export interface DistLockConfig {
  ttl?: Duration
  wait?: Duration
  retryDelay?: Duration
  retryJitter?: number
  backendTimeout?: Duration
}
