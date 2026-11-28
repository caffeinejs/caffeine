import { type Duration, formatDuration, Millisecond, Second } from '@caffeinejs/std/duration'

import { MAX_TIMER_DELAY } from '../timeout/timeout.js'
import { ErrFetchyInvalidRetryOptions } from './errors.js'

/** Maps a 1-based attempt number, the attempt that just failed, to the wait before the next one. */
export type Backoff = (attempt: number) => Duration

export interface ExponentialOptions {
  /** Delay before the second attempt. Defaults to 500 milliseconds. */
  initialDelay?: Duration
  /** Growth per attempt. Defaults to 2; 1 keeps every delay at `initialDelay`. */
  multiplier?: number
  /** Upper bound of every delay. Defaults to 30 seconds; at most about 24.8 days, the longest a timer holds. */
  maxDelay?: Duration
  /**
   * Randomization factor in `[0, 1)`: a delay `d` becomes a value in `[d·(1−jitter), d·(1+jitter)]`, cut at
   * `maxDelay`. A delay that reached the cap is spread over `[maxDelay·(1−jitter), maxDelay]`. Defaults to 0.5;
   * `0` waits exactly.
   */
  jitter?: number
}

function invalid(reason: string, solution: string): ErrFetchyInvalidRetryOptions {
  return new ErrFetchyInvalidRetryOptions('exponential()', reason, solution)
}

/**
 * A delay of `initialDelay · multiplier^(attempt−1)`, capped at `maxDelay`, then randomized by `jitter` without
 * passing the cap. Spread delays keep clients that failed together from retrying together.
 *
 * @example
 * ```ts
 * @Retry({ backoff: exponential({ jitter: 0.2 }) })
 * // A constant delay of 1 second, spread by a quarter either way
 * @Retry({ backoff: exponential({ initialDelay: 1 * Second, multiplier: 1, jitter: 0.25 }) })
 * ```
 * @throws {@link ErrFetchyInvalidRetryOptions} when an option is out of range.
 */
export function exponential(options: ExponentialOptions = {}): Backoff {
  const { initialDelay = 500 * Millisecond, multiplier = 2, maxDelay = 30 * Second, jitter = 0.5 } = options

  // A wait above MAX_TIMER_DELAY fires after 1 ms, so no delay may reach it.
  if (!(initialDelay >= 0 && initialDelay <= MAX_TIMER_DELAY)) {
    throw invalid(
      `initialDelay must be between 0s and ${formatDuration(MAX_TIMER_DELAY)}, got "${formatDuration(initialDelay)}"`,
      'Pass a Duration such as 500 * Millisecond',
    )
  }

  if (!Number.isFinite(multiplier) || multiplier < 1) {
    throw invalid(`multiplier must be a finite number of at least 1, got "${multiplier}"`, 'Set multiplier to 2')
  }

  if (!(maxDelay >= 0 && maxDelay <= MAX_TIMER_DELAY)) {
    throw invalid(
      `maxDelay must be between 0s and ${formatDuration(MAX_TIMER_DELAY)}, got "${formatDuration(maxDelay)}"`,
      'Pass a Duration such as 30 * Second',
    )
  }

  if (!Number.isFinite(jitter) || jitter < 0 || jitter >= 1) {
    throw invalid(
      `jitter must be at least 0 and less than 1, got "${jitter}"`,
      'Set jitter to 0.5, or 0 to wait exactly',
    )
  }

  // Nothing multiplied stays nothing, and `0 · multiplier^n` is NaN once the power overflows.
  if (initialDelay === 0) {
    return () => 0
  }

  return attempt => {
    const raw = initialDelay * multiplier ** (attempt - 1)
    const base = Math.min(raw, maxDelay)
    if (jitter === 0) {
      return base
    }

    // The band is cut at the cap instead of collapsing onto it, so capped delays still differ between clients.
    const low = base * (1 - jitter)
    const high = base * (1 + jitter)
    const top = Math.min(high, maxDelay)
    const delay = low + Math.random() * (top - low)
    return delay < top ? delay : top
  }
}
