/** How a leader's flight ended: its response was stored, a stale entry was served in its place, or neither. */
export type FlightOutcome = 'stored' | 'rescued' | 'not-stored'

/** The flights of one install, by store key. */
export type FlightTable = Map<string, Flight>

/** One handler run that concurrent misses for the same key wait on. */
export class Flight {
  readonly done: Promise<FlightOutcome>
  readonly #table: FlightTable
  readonly #key: string
  readonly #timer: NodeJS.Timeout
  #resolve!: (outcome: FlightOutcome) => void

  constructor(table: FlightTable, key: string, ms: number) {
    this.#table = table
    this.#key = key
    this.done = new Promise<FlightOutcome>(resolve => {
      this.#resolve = resolve
    })
    // Settles the flight of a leader that never reports back, and bounds every request waiting on it.
    this.#timer = setTimeout(() => this.settle('not-stored'), ms)
    this.#timer.unref()
    table.set(key, this)
  }

  settle(outcome: FlightOutcome): void {
    clearTimeout(this.#timer)
    // Never removes a newer flight under the same key.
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
