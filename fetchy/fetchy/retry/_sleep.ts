import type { Duration } from '@caffeinejs/std/duration'

// Resolves after `delay`, or rejects with the signal's reason once it aborts. A wait of 0 or less needs no timer.
export function sleep(delay: Duration, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }

    if (delay <= 0) {
      resolve()
      return
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.ceil(delay))

    function onAbort(): void {
      clearTimeout(timer)
      reject(signal?.reason)
    }

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
