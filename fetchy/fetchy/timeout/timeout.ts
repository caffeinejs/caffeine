import { type Duration, formatDuration, Millisecond, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { classOrMember } from '../decorators/decorator_util.js'
import { configureClass, configureMethod } from '../decorators/registrar/registrar.js'
import { ErrFetchy } from '../errors.js'

// The largest delay `setTimeout` honours; above it, runtimes fire after 1 ms instead.
export const MAX_TIMER_DELAY = 2_147_483_647 * Millisecond

/** The timeout of a call that neither `@Timeout()` nor `FetchyBuilder.timeout()` sets. */
export const DEFAULT_TIMEOUT: Duration = 10 * Second

/** Thrown by `@Timeout()` and `FetchyBuilder.build()` when a timeout is not a positive Duration a timer can hold. */
export class ErrFetchyInvalidTimeout extends ErrFetchy {
  constructor(where: string, timeout: Duration) {
    super(
      errMessage(
        `Cannot apply ${where}("${formatDuration(timeout)}"): a timeout must be greater than 0 and at most ${formatDuration(MAX_TIMER_DELAY)}`,
      )
        .solutions('Pass a Duration such as 30 * Second')
        .reference('@caffeinejs/fetchy', ErrFetchyInvalidTimeout)
        .build(),
      'ERR_FETCHY_INVALID_TIMEOUT',
    )
    this.name = 'ErrFetchyInvalidTimeout'
  }
}

// `where` names the API in the message: '@Timeout' or 'FetchyBuilder.timeout'. The negated test refuses NaN too.
export function checkTimeout(where: string, timeout: Duration): Duration {
  if (!(timeout > 0 && timeout <= MAX_TIMER_DELAY)) {
    throw new ErrFetchyInvalidTimeout(where, timeout)
  }

  return timeout
}

// Aborts the call `timeout` from now with a TimeoutError, and earlier when `signal` aborts. `clear` must run once the
// call settles. The signal is combined before the timer starts, so a throw leaves no timer behind.
export function startTimeout(
  timeout: Duration,
  signal: AbortSignal | undefined,
  label: string,
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(
        `Cannot complete "${label}": it did not finish within ${formatDuration(timeout)}`,
        'TimeoutError',
      ),
    )
  }, Math.ceil(timeout))

  return { signal: combined, clear: () => clearTimeout(timer) }
}

/**
 * Bounds each call of an operation, or of every operation of a class, from sending until the converted value
 * returns, retries and their waits included.
 *
 * A method-level `@Timeout()` beats a class-level one, a subclass's beats its base class's, and both beat
 * `FetchyBuilder.timeout()` and the 10 second default.
 *
 * At the deadline the call's signal aborts with a `DOMException` named `TimeoutError`, and the call rejects with it.
 * A transport, interceptor or `Authenticator` of your own must honour `request.signal`: one that ignores it holds the
 * call until it returns.
 *
 * A `Signal()` argument still applies, and whichever aborts first ends the call. A `@RawResponse()` body read after
 * the call returns is not bounded.
 *
 * @throws {@link ErrFetchyInvalidTimeout} when `timeout` is 0 or less, or more than about 24.8 days.
 */
export function Timeout(timeout: Duration) {
  checkTimeout('@Timeout', timeout)

  return classOrMember(
    'Timeout',
    (_target, context) => configureClass(context, spec => spec.timeout(timeout)),
    context => configureMethod(context, spec => spec.timeout(timeout)),
  )
}
