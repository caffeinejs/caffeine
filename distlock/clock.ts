import type { Duration } from '@caffeinejs/std/duration'

/**
 * Where the lock service reads the time and schedules its timers: lease deadlines, renewals, the pauses of a caller
 * waiting for a key, and backend timeouts. Pass the same one to `MemoryLockBackend` to drive both in a test.
 */
export interface LockClock {
  /** Epoch milliseconds, the clock a backend's `LockLease.expiresAt` is written in. */
  now(): number
  /**
   * Calls `callback` once, after `delay`, and returns a handle other than `undefined` for {@link LockClock.clearTimeout}.
   *
   * A clock on real time lets the timer keep the process alive only when `options.ref` is `true`. The lock service sets
   * it for the pauses of a caller waiting for a key, so that a script does not exit during one.
   */
  setTimeout(callback: () => void, delay: Duration, options?: { ref?: boolean }): unknown
  clearTimeout(handle: unknown): void
}

/** The runtime's `Date.now()` and timers. A timer keeps the process alive only when set with `ref`. */
export const systemClock: LockClock = {
  now: () => Date.now(),
  setTimeout: (callback, delay, options) => {
    const timer = setTimeout(callback, delay)
    if (options?.ref !== true) {
      timer.unref?.()
    }
    return timer
  },
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}
