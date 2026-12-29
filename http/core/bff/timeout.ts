import { MAX_TIMER_DELAY, type Duration } from '@caffeinejs/std/duration'

import type { Call } from './call.js'
import { ErrBFFInvalidTimeout, ErrBFFTimeout } from './errors.js'

/**
 * Rejects a call with {@link ErrBFFTimeout} once `limit` has passed.
 *
 * @throws {@link ErrBFFInvalidTimeout} when `limit` is not above zero, or is longer than {@link MAX_TIMER_DELAY}.
 */
export function timeout<T>(limit: Duration): (call: Call<T>) => Call<T> {
  if (!Number.isFinite(limit) || limit <= 0 || limit > MAX_TIMER_DELAY) {
    throw new ErrBFFInvalidTimeout(limit)
  }

  return call => signal => deadline(call, signal, limit)
}

function deadline<T>(call: Call<T>, signal: AbortSignal, ms: number): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }

  const controller = new AbortController()
  const onParent = (): void => {
    controller.abort(signal.reason)
  }
  signal.addEventListener('abort', onParent, { once: true })

  // Referenced on purpose: it is what settles a call that ignores the signal.
  const timer = setTimeout(() => {
    controller.abort(new ErrBFFTimeout(ms))
  }, ms)

  return new Promise((resolve, reject) => {
    let done = false

    const finish = (settle: () => void): void => {
      if (done) {
        return
      }

      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onParent)
      controller.signal.removeEventListener('abort', onAbort)
      settle()
    }

    function onAbort(): void {
      finish(() => reject(controller.signal.reason))
    }

    controller.signal.addEventListener('abort', onAbort)

    // A call that ignores the signal can reject after the deadline has already won. `done` drops that
    // rejection so it is not unobserved.
    Promise.resolve()
      .then(() => {
        if (!done) {
          return call(controller.signal)
        }

        return undefined
      })
      .then(
        value => {
          if (!done) {
            finish(() => resolve(value as T))
          }
        },
        (error: unknown) => {
          if (!done) {
            finish(() => reject(error))
          }
        },
      )
  })
}
