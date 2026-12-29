import type { SignalDispatcher, ShutdownSignal } from './signals.js'

/** Conventional exit codes for a process terminated by a signal (128 + signal number). */
const FORCED_EXIT_CODES: Readonly<Record<ShutdownSignal, number>> = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
  SIGQUIT: 131,
}

/**
 * Closes the application on a signal, and exits at once on a second one. A finished close sets the exit code and does
 * not end the process.
 */
export class GracefulShutdown {
  readonly #close: () => Promise<void>
  readonly #dispatcher: SignalDispatcher
  readonly #handlers = new Map<ShutdownSignal, () => void>()
  #shuttingDown = false

  constructor(close: () => Promise<void>, dispatcher: SignalDispatcher) {
    this.#close = close
    this.#dispatcher = dispatcher
  }

  /** Whether a shutdown is already running. */
  get shuttingDown(): boolean {
    return this.#shuttingDown
  }

  /** Installs a handler per signal. Passing `false` installs none. */
  install(signals: readonly ShutdownSignal[] | false): void {
    if (signals === false) {
      return
    }

    for (const signal of signals) {
      if (this.#handlers.has(signal)) {
        continue
      }

      const handler = (): void => this.#onSignal(signal)
      this.#handlers.set(signal, handler)
      this.#dispatcher.on(signal, handler)
    }
  }

  /** Removes every installed handler, so a closed application leaves nothing behind on the process. */
  uninstall(): void {
    for (const [signal, handler] of this.#handlers) {
      this.#dispatcher.off(signal, handler)
    }

    this.#handlers.clear()
  }

  #onSignal(signal: ShutdownSignal): void {
    // A second signal means someone is waiting and the drain is taking too long. Honour that immediately —
    // a framework that ignores the second Ctrl+C teaches people to reach for `kill -9`.
    if (this.#shuttingDown) {
      this.#dispatcher.exit(FORCED_EXIT_CODES[signal])
      return
    }

    this.#shuttingDown = true

    this.#close().then(
      () => {
        this.#dispatcher.setExitCode(0)
      },
      (error: unknown) => {
        this.#dispatcher.error('Caffeine: graceful shutdown failed', error)
        this.#dispatcher.setExitCode(1)
      },
    )
  }
}
