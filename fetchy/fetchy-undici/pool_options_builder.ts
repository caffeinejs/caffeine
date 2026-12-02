import type { ConnectionOptions } from 'node:tls'

import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'
import type { Dispatcher, Pool } from 'undici'

/**
 * Fluent builder for `undici.Pool.Options`.
 */
export class PoolOptionsBuilder {
  private readonly options: Pool.Options = {}

  connections(n: number): this {
    this.options.connections = n
    return this
  }

  socketPath(path: string): this {
    this.options.socketPath = path
    return this
  }

  keepAliveTimeout(timeout: Duration): this {
    this.options.keepAliveTimeout = timeout
    return this
  }

  keepAliveMaxTimeout(timeout: Duration): this {
    this.options.keepAliveMaxTimeout = timeout
    return this
  }

  keepAliveTimeoutThreshold(threshold: Duration): this {
    this.options.keepAliveTimeoutThreshold = threshold
    return this
  }

  pipelining(n: number): this {
    this.options.pipelining = n
    return this
  }

  tls(opts: ConnectionOptions): this {
    this.options.connect = opts
    return this
  }

  maxHeaderSize(size: ByteSize): this {
    this.options.maxHeaderSize = size
    return this
  }

  headersTimeout(timeout: Duration): this {
    // undici takes this one in whole milliseconds.
    this.options.headersTimeout = Math.ceil(timeout)
    return this
  }

  bodyTimeout(timeout: Duration): this {
    // undici takes this one in whole milliseconds.
    this.options.bodyTimeout = Math.ceil(timeout)
    return this
  }

  /**
   * Builds each connection of an origin's pool, as the `factory` of a `Pool` does.
   */
  factory(f: (origin: URL, opts: object) => Dispatcher): this {
    this.options.factory = f
    return this
  }

  build(): Pool.Options {
    return { ...this.options }
  }
}
