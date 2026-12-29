import type { Duration } from '@caffeinejs/std/duration'

/**
 * Where the lock service reads the time and schedules its timers. Pass the same one to `MemoryLockBackend` to drive
 * both in a test.
 */
export interface LockClock {
  /** Epoch milliseconds, the clock a backend's `LockLease.expiresAt` is written in. */
  now(): number
  /**
   * Calls `callback` once, after `delay`. The timer may keep the process alive only when `options.ref` is `true`.
   *
   * @returns A handle for {@link LockClock.clearTimeout}, never `undefined`.
   */
  setTimeout(callback: () => void, delay: Duration, options?: { ref?: boolean }): unknown
  clearTimeout(handle: unknown): void
}

/** The runtime's `Date.now()` and timers. */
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
