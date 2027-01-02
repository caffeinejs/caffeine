import type { JobFunction } from './scheduler.js'

/** A job that records the time of each run. */
export function recording(): { run: () => void; runs: number[] } {
  const runs: number[] = []

  return {
    runs,
    run: () => {
      runs.push(Date.now())
    },
  }
}

/** A job that stays running until `release()`, or until it is aborted when `obeys` is set. */
export function held(options: { obeys?: boolean } = {}): {
  run: JobFunction
  signals: AbortSignal[]
  release: () => void
} {
  const signals: AbortSignal[] = []
  const releases: Array<() => void> = []
  const run: JobFunction = ({ signal }) =>
    new Promise<void>(resolve => {
      signals.push(signal)
      releases.push(resolve)
      if (options.obeys === true) {
        signal.addEventListener('abort', () => resolve())
      }
    })

  return {
    run,
    signals,
    release: () => {
      for (const release of releases.splice(0)) {
        release()
      }
    },
  }
}

/** Whether `promise` has settled by now. */
export function watch(promise: Promise<unknown>): { settled: boolean } {
  const state = { settled: false }
  void promise.finally(() => {
    state.settled = true
  })

  return state
}
