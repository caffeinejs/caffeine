import { EventEmitter, on } from 'node:events'

import type { SSEEvent } from '@caffeinejs/http'

/** A fan-out over `node:events`, as an application writes one: every subscriber gets each event published. */
export class Hub {
  readonly #emitter = new EventEmitter().setMaxListeners(0)
  #closed = false

  /** Delivers `event` to every subscriber; returns how many there were. */
  publish(event: SSEEvent): number {
    const subscribers = this.#emitter.listenerCount('event')
    this.#emitter.emit('event', event)
    return subscribers
  }

  /** Subscribes now: the events published from now on, until `signal` aborts or the hub closes; none once it has closed. */
  subscribe(signal: AbortSignal): AsyncIterable<SSEEvent> {
    // `on()` throws at once for an aborted signal, and never ends for a close that came before it.
    if (this.#closed || signal.aborted) {
      return (async function* () {
        yield* []
      })()
    }
    const live = on(this.#emitter, 'event', { signal, close: ['close'] })
    return (async function* () {
      try {
        for await (const [event] of live) {
          yield event as SSEEvent
        }
      } catch (err) {
        if (!signal.aborted) {
          throw err
        }
      }
    })()
  }

  /** Ends every subscription once it has read what was published before. */
  close(): void {
    this.#closed = true
    this.#emitter.emit('close')
  }

  get subscribers(): number {
    return this.#emitter.listenerCount('event')
  }
}
