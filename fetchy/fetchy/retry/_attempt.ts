import { type Duration, formatDuration } from '@caffeinejs/std/duration'

import { requestLabel } from '../errors.js'
import type { FetchyRequest } from '../request.js'
import { MAX_TIMER_DELAY, startTimeout } from '../timeout/timeout.js'
import type { RetryBudget } from './_budget.js'
import { ErrFetchyInvalidRetryOptions } from './errors.js'
import type { RetryOptions } from './options.js'

// The rules every attempt follows, whether the retry loop sends it or a body resume does.

export interface AttemptRequest {
  readonly request: FetchyRequest
  // Runs once the send settles: stops the attempt timer.
  readonly clear: () => void
  // Whether the attempt timer, not the call, ended the send.
  readonly timedOut: () => boolean
}

// A numbered copy of the call's request, bounded by `attemptTimeout` when set.
export function attemptRequest(base: FetchyRequest, attempt: number, options: RetryOptions): AttemptRequest {
  const request = base.clone()
  request.attempt = attempt

  if (options.attemptTimeout === undefined) {
    return { request, clear: () => undefined, timedOut: () => false }
  }

  const timer = startTimeout(options.attemptTimeout, base.signal, requestLabel(base))
  request.signal = timer.signal

  return { request, clear: timer.clear, timedOut: () => timer.signal.aborted && base.signal?.aborted !== true }
}

// Whether a wait of `delay` would end after the call's timeout, which would then end the call with a TimeoutError.
function pastDeadline(base: FetchyRequest, delay: Duration): boolean {
  return base.deadline !== undefined && performance.now() + delay >= base.deadline
}

// The wait after attempt `attempt` fails, before any server wait lengthens it.
function backoffDelay(options: RetryOptions, attempt: number): Duration {
  if (typeof options.backoff === 'number') {
    return options.backoff
  }

  const delay: unknown = options.backoff(attempt)

  if (!(typeof delay === 'number' && delay >= 0 && delay <= MAX_TIMER_DELAY)) {
    throw new ErrFetchyInvalidRetryOptions(
      '@Retry',
      `backoff returned "${typeof delay === 'number' ? formatDuration(delay) : String(delay)}" for attempt ${attempt}`,
      `Return a Duration from 0s to ${formatDuration(MAX_TIMER_DELAY)}, such as 500 * Millisecond`,
    )
  }

  return delay
}

// The wait before the attempt after `attempt`, which failed in a way that can be retried, or undefined when none may
// follow. The failure takes a token first, then the limits decide. `serverWait`, what the response asked for, can
// lengthen the backoff; without a `maxRetryAfter`, the call's deadline bounds it.
export function nextWait(
  base: FetchyRequest,
  attempt: number,
  options: RetryOptions,
  budget: RetryBudget | undefined,
  serverWait: Duration = 0,
): Duration | undefined {
  budget?.failure()

  if (attempt >= options.maxAttempts || budget?.allows() === false) {
    return undefined
  }

  if (serverWait > MAX_TIMER_DELAY || (options.maxRetryAfter !== undefined && serverWait > options.maxRetryAfter)) {
    return undefined
  }

  const delay = Math.max(backoffDelay(options, attempt), serverWait)

  return pastDeadline(base, delay) ? undefined : delay
}
