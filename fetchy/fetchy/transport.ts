import { toTransportError } from './errors.js'
import type { FetchyRequest } from './request.js'
import type { FetchyResponse } from './response.js'

/**
 * Sends a client's requests.
 *
 * `FetchTransport` and the transport `UndiciTransportFactory` provides follow redirects up to 20, to any origin.
 * `FetchTransport` takes `init.redirect`; a `UndiciTransport` built over a dispatcher of your own follows what that
 * dispatcher does, and a transport of your own decides for itself. Past 20 redirects, `FetchTransport` fails with
 * `ErrFetchyNetwork` where its `fetch` gives the failure no code, and the transport `UndiciTransportFactory` provides
 * hands back the last redirect response, which fails as `ErrFetchyHTTP`.
 *
 * A failure of `send()`, thrown or rejected, reaches interceptors and callers as an `ErrFetchyTransport` whose `cause`
 * is that failure, or as `request.signal.reason` once the signal has aborted. An `ErrFetchy` passes through unchanged
 * otherwise, such as one a transport classified itself: `FetchTransport` throws `ErrFetchyInvalidRequest`,
 * `ErrFetchyNetwork`, `ErrFetchyInvalidResponse` and `ErrFetchyResponseTooLarge`. A transport throws its own errors.
 *
 * `send()`, and the body of the response it returns, must reject once `request.signal` aborts: the call's timeout and a
 * `Signal()` argument end the call only through it. Once the signal has aborted, any failure inside the call, a body
 * read, an interceptor or an authenticator, fails it with `request.signal.reason`; a `@RawResponse()` body read after
 * the call returned does not.
 */
export interface Transport {
  send(request: FetchyRequest): Promise<FetchyResponse>

  /**
   * Releases what the transport owns, such as pooled connections. `FetchyClient.close()` calls it once.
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
    send(request) {
      let sent: Promise<FetchyResponse>

      try {
        sent = transport.send(request)
      } catch (error) {
        return Promise.reject(toTransportError(error, request))
      }

      return sent.then(undefined, (error: unknown) => {
        throw toTransportError(error, request)
      })
    },
  }
}
