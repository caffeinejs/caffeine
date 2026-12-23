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
   * None of the lock service's timers needs to keep the process alive: a clock on real time should not let them.
   */
  setTimeout(callback: () => void, delay: Duration): unknown
  clearTimeout(handle: unknown): void
}

/** The runtime's `Date.now()` and timers. Its timers never keep the process alive. */
export const systemClock: LockClock = {
  now: () => Date.now(),
  setTimeout: (callback, delay) => {
    const timer = setTimeout(callback, delay)
    timer.unref?.()
    return timer
  },
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}
