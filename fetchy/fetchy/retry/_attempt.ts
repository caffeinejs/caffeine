import { type Duration, formatDuration } from '@caffeinejs/std/duration'

import { ErrFetchyTransport, requestLabel, transportCodeOf } from '../errors.js'
import type { FetchyRequest } from '../request.js'
import { MAX_TIMER_DELAY, startTimeout } from '../timeout/timeout.js'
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
export function pastDeadline(base: FetchyRequest, delay: Duration): boolean {
  return base.deadline !== undefined && performance.now() + delay >= base.deadline
}

// The code `errorCodes` is matched against: the transport's code of an ErrFetchyTransport, the code of any other error
// or of its cause.
export function failureCode(error: unknown): string | undefined {
  return error instanceof ErrFetchyTransport ? error.transportCode : transportCodeOf(error)
}

// The wait after attempt `attempt` fails, before any server wait lengthens it.
export function backoffDelay(options: RetryOptions, attempt: number): Duration {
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
