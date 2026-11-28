import type { Transport, TransportFactory } from '../transport.js'
import { FetchTransport, type FetchTransportOptions } from './fetch_transport.js'

/**
 * Default {@link TransportFactory}, used automatically by `FetchyBuilder.build()` when no explicit
 * `.transportFactory()` was configured. Every transport it provides takes the same options.
 */
export class FetchTransportFactory implements TransportFactory {
  // A FetchTransport holds nothing but its options: every client shares the one built here, where they are checked.
  readonly #transport: FetchTransport

  /**
   * @throws `ErrFetchyInvalidTransportOptions` when `maxResponseSize` is not a whole number of bytes of 0 or more
   */
  constructor(options: FetchTransportOptions = {}) {
    this.#transport = new FetchTransport(options)
  }

  provide(_baseURL: string): Transport {
    return this.#transport
  }
}
