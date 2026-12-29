import type { Duration } from '@caffeinejs/std/duration'

import type { Authenticator } from './authenticator.js'
import type { CallAdapterFactory } from './call_adapter.js'
import { FetchTransportFactory } from './fetch/index.js'
import { Fetchy } from './fetchy.js'
import type { Interceptor, InterceptorFunction } from './interceptor.js'
import { toInterceptor } from './interceptor.js'
import { JSONResponseConverter, type JSONReviver, type ResponseConverter } from './response_converter.js'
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
  #reviver: JSONReviver | undefined
  #authenticator: Authenticator | undefined
  #timeout: Duration | undefined

  /**
   * The URL every operation's path is appended to, after any path of its own. A query, a fragment or credentials in it
   * are never sent.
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

  /**
   * Sets the converter of every operation that, with its class, names none. It replaces the default JSON converter, and
   * with it a reviver set with `.reviver()`.
   */
  responseConverter(converter: ResponseConverter): this {
    this.#responseConverter = converter
    return this
  }

  /**
   * Sets the reviver the default JSON converter hands to `JSON.parse`, such as one that turns ISO 8601 strings into
   * `Date`s. An operation with another converter does not use it.
   */
  reviver(reviver: JSONReviver): this {
    this.#reviver = reviver
    return this
  }

  /** Sets the {@link Authenticator} that answers 401 responses. */
  authenticator(authenticator: Authenticator): this {
    this.#authenticator = authenticator
    return this
  }

  /**
   * Sets the timeout of each call that no `@Timeout()` covers, retries and their waits included, 10 seconds by default.
   * A call it ends rejects with a `DOMException` named `TimeoutError`.
   */
  timeout(timeout: Duration): this {
    this.#timeout = timeout
    return this
  }

  /** @throws {@link ErrFetchyInvalidTimeout} when the timeout is 0 or less, or more than about 24.8 days. */
  build(): Fetchy {
    return new Fetchy({
      baseURL: this.#baseURL,
      transportFactory: this.#transportFactory ?? new FetchTransportFactory(),
      interceptors: this.#interceptors,
      callAdapterFactories: this.#callAdapterFactories,
      responseConverter:
        this.#responseConverter ??
        (this.#reviver === undefined ? undefined : new JSONResponseConverter({ reviver: this.#reviver })),
      authenticator: this.#authenticator,
      timeout: this.#timeout,
    })
  }
}

export function newClient(): FetchyBuilder {
  return new FetchyBuilder()
}
