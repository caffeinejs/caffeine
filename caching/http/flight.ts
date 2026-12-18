import type { Duration } from '@caffeinejs/std/duration'

/** How a leader's flight ended: its response was stored, a stale entry was served in its place, or neither. */
export type FlightOutcome = 'stored' | 'rescued' | 'not-stored'

/** The flights of one install, by store key. */
export type FlightTable = Map<string, Flight>

/**
 * One handler run that concurrent misses for the same key wait on.
 *
 * The leader settles it from its store hook. The timer is the settlement for a leader whose store hook never
 * runs — a handler that never returns — and bounds every follower at once: followers hold no
 * timer of their own. The timer runs from `arm()`, or from construction when given `ms`. Settling is first-wins, and a
 * flight only ever removes itself from the table, never a newer flight under the same key.
 */
export class Flight {
  readonly done: Promise<FlightOutcome>
  readonly #table: FlightTable
  readonly #key: string
  #timer: NodeJS.Timeout | undefined
  #settled = false
  #resolve!: (outcome: FlightOutcome) => void

  constructor(table: FlightTable, key: string, ms?: Duration) {
    this.#table = table
    this.#key = key
    this.done = new Promise<FlightOutcome>(resolve => {
      this.#resolve = resolve
    })
    if (ms !== undefined) {
      this.arm(ms)
    }
    table.set(key, this)
  }

  /** Starts the timer that settles the flight `not-stored` after `ms`, replacing any running. It never touches the table. */
  arm(ms: Duration): void {
    if (this.#settled) {
      return
    }

    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.settle('not-stored'), ms)
    this.#timer.unref()
  }

  settle(outcome: FlightOutcome): void {
    if (this.#settled) {
      return
    }

    this.#settled = true
    clearTimeout(this.#timer)
    if (this.#table.get(this.#key) === this) {
      this.#table.delete(this.#key)
    }
    this.#resolve(outcome)
  }

  /** `done`, unless `signal` aborts first: then `undefined`, at once for a signal already aborted. */
  wait(signal: AbortSignal): Promise<FlightOutcome | undefined> {
    if (signal.aborted) {
      return Promise.resolve(undefined)
    }

    return new Promise(resolve => {
      const onAbort = () => resolve(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
      // `done` only ever resolves.
      void this.done.then(outcome => {
        signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      })
    })
  }
}
