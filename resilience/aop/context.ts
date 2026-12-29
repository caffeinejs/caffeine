import { contextKey, type ContextStorage, ErrNoContextStorage } from '@caffeinejs/di'

/** One attempt of an annotated method, as the aspect stores it. */
export class Attempt {
  constructor(
    readonly signal: AbortSignal | undefined,
    readonly attempt: number,
  ) {}
}

/** The slot of the container's context storage that holds the attempt the current code runs in. */
export const kResilienceAttempt = contextKey<Attempt>('@caffeinejs/resilience:attempt')

/**
 * The attempt of the annotated method the current code runs in. Inject it below the method to read the attempt's signal
 * without passing it down; outside every attempt, both fields are `undefined`.
 */
export class ResilienceContext {
  readonly #storage: ContextStorage | undefined

  constructor(storage?: ContextStorage) {
    this.#storage = storage
  }

  /**
   * The attempt's signal, which aborts at its time limit or when the caller aborts.
   *
   * @throws {@link ErrNoContextStorage} when the container has no context storage.
   */
  get signal(): AbortSignal | undefined {
    return this.#current('ResilienceContext.signal')?.signal
  }

  /**
   * The attempt's number, from 1: the first call is 1, the first retry 2.
   *
   * @throws {@link ErrNoContextStorage} when the container has no context storage.
   */
  get attempt(): number | undefined {
    return this.#current('ResilienceContext.attempt')?.attempt
  }

  #current(read: string): Attempt | undefined {
    if (this.#storage === undefined) {
      throw new ErrNoContextStorage(`read ${read}`)
    }

    return this.#storage.getStore()?.get(kResilienceAttempt)
  }
}
