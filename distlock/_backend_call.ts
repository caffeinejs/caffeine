import type { Duration } from '@caffeinejs/std/duration'

import type { LockClock } from './clock.js'
import { ErrLockBackendTimeout, type LockBackendOperation } from './errors.js'

// Runs one backend call and settles on whichever comes first: its answer, `timeout`, or `signal` aborting. The call
// gets a signal that aborts on either of the last two. A value that answers after the call was given up goes to
// `onLate`; a late rejection is dropped.
export function backendCall<T>(
  clock: LockClock,
  operation: LockBackendOperation,
  key: string,
  timeout: Duration,
  signal: AbortSignal | undefined,
  call: (signal: AbortSignal) => Promise<T>,
  onLate?: (value: T) => void,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason)
  }

  const controller = new AbortController()
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])

  return new Promise<T>((resolve, reject) => {
    let late = false
    const cleanup = (): void => {
      clock.clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    const timer = clock.setTimeout(() => {
      late = true
      cleanup()
      const error = new ErrLockBackendTimeout(operation, key, timeout)
      controller.abort(error)
      reject(error)
    }, Math.ceil(timeout))

    const onAbort = (): void => {
      late = true
      cleanup()
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    Promise.try(() => call(combined)).then(
      value => {
        if (late) {
          onLate?.(value)
        } else {
          cleanup()
          resolve(value)
        }
      },
      (error: unknown) => {
        if (!late) {
          cleanup()
          reject(error)
        }
      },
    )
  })
}
