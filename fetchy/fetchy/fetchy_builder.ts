import type { Duration } from '@caffeinejs/std/duration'

import type { Authenticator } from './authenticator.js'
import type { CallAdapterFactory } from './call_adapter.js'
import { FetchTransportFactory } from './fetch/index.js'
import { Fetchy } from './fetchy.js'
import type { Interceptor, InterceptorFunction } from './interceptor.js'
import { toInterceptor } from './interceptor.js'
import type { ResponseConverter } from './response_converter.js'
import type { TransportFactory } from './transport.js'

/**
 * Fluent builder for a {@link Fetchy}. Defaults to a native `fetch()`-based transport when
 * `.transportFactory()` is never called.
 */
export class FetchyBuilder {
  #baseURL = ''
  #transportFactory: TransportFactory | undefined
  readonly #interceptors: Interceptor[] = []
  readonly #callAdapterFactories: CallAdapterFactory[] = []
  #responseConverter: ResponseConverter | undefined
  #authenticator: Authenticator | undefined
  #timeout: Duration | undefined

  /**
   * The URL every operation's path is appended to. A path of its own, as in `https://api.test/v1`, prefixes every
   * operation, and an operation that adds no path, on a class that adds none, calls the URL as written: `/v1`, not
   * `/v1/`. A trailing slash on `url`, or one right before its query or fragment, is dropped. One an operation writes is
   * sent as written: `@GET('/users/')` calls `/v1/users/`, and `@GET('/')` under `@API('/users')` calls `/v1/users/`.
   * So does a class path when its operation adds none: `@API('/users/')` with `@GET()` calls `/v1/users/`.
   *
   * Only the scheme, host, port and path of `url` are used. A query, a fragment and credentials in it are never sent: add
   * a query parameter or an `authorization` header that every call needs with an interceptor.
   */
  baseURL(url: string): this {
    // The slash that ends the path, else one that ends the text: a slash inside the query stays.
    this.#baseURL = url.replace(/^([^?#]*)\/(?=[?#])|\/$/, '$1')
    return this
  }

  transportFactory(factory: TransportFactory): this {
    this.#transportFactory = factory
    return this
  }

  addInterceptor(interceptor: Interceptor | InterceptorFunction): this {
    this.#interceptors.push(toInterceptor(interceptor))
    return this
  }

  addCallAdapterFactory(factory: CallAdapterFactory): this {
    this.#callAdapterFactories.push(factory)
    return this
  }

  responseConverter(converter: ResponseConverter): this {
    this.#responseConverter = converter
    return this
  }

  /**
   * Sets the {@link Authenticator} that answers 401 responses. It runs between the interceptors and the transport,
   * wherever this call sits among the `addInterceptor()` calls.
   */
  authenticator(authenticator: Authenticator): this {
    this.#authenticator = authenticator
    return this
  }

  /**
   * Sets how long each call of every API client the built client creates may take, retries and their waits included.
   *
   * Unset, a call gets 10 seconds, so set one that suits the API, here or with `@Timeout()`, which beats it.
   *
   * At the deadline the call's signal aborts with a `DOMException` named `TimeoutError`, and the call rejects with it.
   * A `Signal()` argument still applies, and whichever aborts first ends the call.
   */
  timeout(timeout: Duration): this {
    this.#timeout = timeout
    return this
  }

  /**
   * Builds the client.
   *
   * @throws {@link ErrFetchyInvalidTimeout} when the timeout is 0 or less, or more than about 24.8 days.
   */
  build(): Fetchy {
    return new Fetchy({
      baseURL: this.#baseURL,
      transportFactory: this.#transportFactory ?? new FetchTransportFactory(),
      interceptors: this.#interceptors,
      callAdapterFactories: this.#callAdapterFactories,
      responseConverter: this.#responseConverter,
      authenticator: this.#authenticator,
      timeout: this.#timeout,
    })
  }
}

export function newClient(): FetchyBuilder {
  return new FetchyBuilder()
}
