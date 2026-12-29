/** Whether the process is functioning. `broken` tells the orchestrator to restart the container. */
export type LivenessState = 'correct' | 'broken'

/** Whether the process should receive traffic. `refusing` tells the orchestrator to remove it from routing. */
export type ReadinessState = 'accepting' | 'refusing'

/**
 * Whether the application is live, ready, started and draining, as an orchestrator understands it. Report a failing
 * dependency with a `HealthIndicator` and never with {@link markBroken}, which gets the container restarted.
 */
export class ApplicationAvailability {
  #live: LivenessState = 'correct'
  #ready: ReadinessState = 'refusing'
  #started = false
  #draining = false
  #livenessReason: string | undefined
  #readinessReason: string | undefined = 'starting'

  get live(): LivenessState {
    return this.#live
  }

  get ready(): ReadinessState {
    return this.#ready
  }

  /** Whether boot completed. Backs the startup probe. */
  get started(): boolean {
    return this.#started
  }

  /** Whether shutdown began. Once set, it never clears. */
  get draining(): boolean {
    return this.#draining
  }

  /** Why liveness is `broken`, when it is. */
  get livenessReason(): string | undefined {
    return this.#livenessReason
  }

  /** Why readiness is `refusing`, when it is. */
  get readinessReason(): string | undefined {
    return this.#readinessReason
  }

  /** Marks boot complete, as the startup probe requires. */
  markStarted(): this {
    this.#started = true
    return this
  }

  /** Starts accepting traffic. Ignored once {@link draining}. */
  acceptTraffic(): this {
    if (this.#draining) {
      return this
    }

    this.#ready = 'accepting'
    this.#readinessReason = undefined
    return this
  }

  /** Stops accepting traffic without draining, e.g. while a required dependency is being re-established. */
  refuseTraffic(reason: string): this {
    this.#ready = 'refusing'
    this.#readinessReason = reason
    return this
  }

  /** Enters shutdown: readiness refuses immediately and permanently, liveness stays `correct`. */
  beginDrain(reason: string = 'shutdown'): this {
    this.#draining = true
    return this.refuseTraffic(reason)
  }

  /** Declares the process unrecoverable, for the orchestrator to restart the container. */
  markBroken(reason: string): this {
    this.#live = 'broken'
    this.#livenessReason = reason
    return this
  }

  /** Clears a previous {@link markBroken}. */
  markCorrect(): this {
    this.#live = 'correct'
    this.#livenessReason = undefined
    return this
  }
}
