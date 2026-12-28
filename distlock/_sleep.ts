import type { Duration } from '@caffeinejs/std/duration'

import type { LockClock } from './clock.js'

// A caller waiting for a key. `wake` ends the pause it is in, and is unset outside one.
export interface Waiter {
  wake: (() => void) | undefined
}

// Resolves after `ms`, as soon as one of `signals` aborts, or when `waiter.wake`, if given a waiter, is called: it is
// set for as long as the pause lasts. A pause with a waiter keeps the process alive, because a caller is waiting for its
// end. Never rejects: the caller looks at what ended it.
export function sleep(
  clock: LockClock,
  ms: Duration,
  waiter: Waiter | undefined,
  ...signals: Array<AbortSignal | undefined>
): Promise<void> {
  if (ms <= 0 || signals.some(signal => signal?.aborted)) {
    return Promise.resolve()
  }

  return new Promise(resolve => {
    const wake = (): void => {
      clock.clearTimeout(timer)
      if (waiter !== undefined) {
        waiter.wake = undefined
      }
      for (const signal of signals) {
        signal?.removeEventListener('abort', wake)
      }

      resolve()
    }

    const timer = clock.setTimeout(wake, ms, { ref: waiter !== undefined })
    if (waiter !== undefined) {
      waiter.wake = wake
    }

    for (const signal of signals) {
      signal?.addEventListener('abort', wake, { once: true })
    }
  })
}
