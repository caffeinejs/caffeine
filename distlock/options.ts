import { type Duration, Millisecond, Second } from '@caffeinejs/std/duration'

import type { LockClock } from './clock.js'

/** The settings a lock service runs on, resolved. */
export interface DistLockOptions {
  /** How long a lease is good for when a call does not say. */
  ttl: Duration

  /** How long `acquire` spends retrying when a call does not say. */
  wait: Duration

  /** The delay before the second attempt of `acquire`, before jitter. Later delays can be longer. */
  retryDelay: Duration

  /** The fraction of each pause added to it at random, between `0` and `1`. */
  retryJitter: number

  /**
   * The longest an acquisition attempt, an extension or a release may take before it rejects with
   * `ErrLockBackendTimeout`. Keep it below a third of `ttl` when the work calls `lock.extend()` on a lock that renews.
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
 * What `DistLockBuilder.config` accepts. In a configuration tree a duration is text, such as `'30s'`, and in code a
 * `Duration`, such as `30 * Second`.
 */
export interface DistLockConfig {
  ttl?: Duration
  wait?: Duration
  retryDelay?: Duration
  retryJitter?: number
  backendTimeout?: Duration
}
