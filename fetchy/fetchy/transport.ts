import { toTransportError } from './errors.js'
import type { FetchyRequest } from './request.js'
import type { FetchyResponse } from './response.js'

/**
 * Sends a client's requests. `send()` and the body of its response must reject once `request.signal` aborts: a call's
 * timeout and a `Signal()` argument end the call only through it.
 */
export interface Transport {
  send(request: FetchyRequest): Promise<FetchyResponse>

  /**
   * Releases what the transport owns, such as pooled connections. `Fetchy.close()` calls it once.
   */
  close?(): Promise<void>
}

export interface TransportFactory {
  provide(baseURL: string): Transport
}

// What a client sends through: `transport`, failing with what toTransportError makes of any failure, thrown or
// rejected.
export function checkedTransport(transport: Transport): Transport {
  return {
    async send(request) {
      try {
        return await transport.send(request)
      } catch (error) {
        throw toTransportError(error, request)
      }
    },
  }
}
