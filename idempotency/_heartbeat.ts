import type { Duration } from '@caffeinejs/std/duration'

// Calls `beat` every `interval`, one call at a time, on unref'd timers, until `stop()` or `beat` resolves `false`.
// A `beat` that rejects counts as `true`: the next one tries again.
export function startHeartbeat(interval: Duration, beat: () => Promise<boolean>): { stop(): void } {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const schedule = (): void => {
    timer = setTimeout(() => {
      timer = undefined
      beat().then(
        again => {
          if (again && !stopped) {
            schedule()
          }
        },
        () => {
          if (!stopped) {
            schedule()
          }
        },
      )
    }, Math.ceil(interval))
    timer.unref()
  }

  schedule()

  return {
    stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    },
  }
}
