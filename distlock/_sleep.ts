import type { Duration } from '@caffeinejs/std/duration'

import type { LockClock } from './clock.js'

// Resolves after `ms`, as soon as one of `signals` aborts, or when the function it adds to `pauses`, if given, is
// called, which leaves `pauses` once the pause is over. Never rejects: the caller looks at what ended it.
export function sleep(
  clock: LockClock,
  ms: Duration,
  pauses: Set<() => void> | undefined,
  ...signals: Array<AbortSignal | undefined>
): Promise<void> {
  if (ms <= 0 || signals.some(signal => signal?.aborted)) {
    return Promise.resolve()
  }

  return new Promise(resolve => {
    const wake = (): void => {
      clock.clearTimeout(timer)
      pauses?.delete(wake)
      for (const signal of signals) {
        signal?.removeEventListener('abort', wake)
      }

      resolve()
    }

    const timer = clock.setTimeout(wake, ms)
    pauses?.add(wake)

    for (const signal of signals) {
      signal?.addEventListener('abort', wake, { once: true })
    }
  })
}
