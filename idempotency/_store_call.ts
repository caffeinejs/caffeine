import type { Duration } from '@caffeinejs/std/duration'

import { ErrIdempotencyStore, type IdempotencyStoreOperation } from './errors.js'

// Runs one store call under `timeout` alone. Rejects ErrIdempotencyStore for `operation`, with `timedOut`
// when the timer won; a store answer that comes after it goes to `onLate`, since the store may still have acted on
// the call. No caller's signal ever reaches a store: a request that ends must not cancel a completion.
export function storeCall<T>(
  operation: IdempotencyStoreOperation,
  timeout: Duration,
  call: (signal: AbortSignal) => Promise<T>,
  onLate?: (answer: PromiseSettledResult<T>) => void,
): Promise<T> {
  const controller = new AbortController()

  return new Promise<T>((resolve, reject) => {
    let late = false
    const timer = setTimeout(() => {
      late = true
      const error = new ErrIdempotencyStore(operation, { timeout })
      controller.abort(error)
      reject(error)
    }, Math.ceil(timeout))
    timer.unref()

    // Whether the call returned its promise: one that throws before is wrapped for this operation, whatever it threw.
    let returned = false
    Promise.try(() => {
      const pending = call(controller.signal)
      returned = true
      return pending
    }).then(
      value => {
        clearTimeout(timer)
        if (late) {
          onLate?.({ status: 'fulfilled', value })
        } else {
          resolve(value)
        }
      },
      (error: unknown) => {
        clearTimeout(timer)
        if (late) {
          onLate?.({ status: 'rejected', reason: error })
        } else {
          reject(
            returned && error instanceof ErrIdempotencyStore
              ? error
              : new ErrIdempotencyStore(operation, { cause: error }),
          )
        }
      },
    )
  })
}
