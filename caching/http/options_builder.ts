import type { InjectionToken } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { CacheTagHeader, ETagGenerator } from './cache_control.js'
import type { HTTPCacheLock } from './lock.js'
import type { CacheObserver } from './observer.js'
import type { HTTPCachingOptions } from './options.js'
import type { HTTPCacheStore } from './store.js'

/** Reads the {@link HTTPCachingOptions} a {@link HTTPCachingOptionsBuilder} built. */
export const kBuild = Symbol('caffeine.caching.build')

/** Builds {@link HTTPCachingOptions}, as in `HTTPCaching(b => b.store(myStore))`. */
export class HTTPCachingOptionsBuilder {
  #config: Partial<HTTPCachingOptions> | undefined
  #store: HTTPCacheStore | InjectionToken<HTTPCacheStore> | undefined
  #etagGenerator: ETagGenerator | InjectionToken<ETagGenerator> | undefined
  #statusHeader: string | undefined
  #observer: CacheObserver | InjectionToken<CacheObserver> | undefined
  #storeTimeout: Duration | undefined
  #lockTimeout: Duration | undefined
  #lock: HTTPCacheLock | InjectionToken<HTTPCacheLock> | undefined
  #varyByQuery: readonly string[] | undefined
  #maxEntrySize: ByteSize | undefined
  #tagHeader: CacheTagHeader | undefined

  /**
   * Reads the settings from a node of the configuration tree, such as `config.app.caching`. A setting made on this
   * builder wins over it.
   */
  config(config: Partial<HTTPCachingOptions>): this {
    this.#config = config
    return this
  }

  /** The store backing cached responses, or a token to resolve one from the container. Required. */
  store(store: HTTPCacheStore | InjectionToken<HTTPCacheStore>): this {
    this.#store = store
    return this
  }

  /**
   * The function hashing a payload into an `ETag`, or a `string` or `symbol` token to resolve one from the container.
   */

  etagGenerator(generator: ETagGenerator | InjectionToken<ETagGenerator>): this {
    this.#etagGenerator = generator
    return this
  }

  /** The cache status header's name. */

  statusHeader(name: string): this {
    this.#statusHeader = name
    return this
  }

  /** The response header that names each response's tags to a CDN. */
  tagHeader(header: CacheTagHeader): this {
    this.#tagHeader = header
    return this
  }

  /** Notified of every cache outcome, or a token to resolve one from the container. */
  observer(observer: CacheObserver | InjectionToken<CacheObserver>): this {
    this.#observer = observer
    return this
  }

  /** How long one store call may take before the request goes on without the cache. */

  storeTimeout(timeout: Duration): this {
    this.#storeTimeout = timeout
    return this
  }

  /**
   * How long a request waits for another's handler run on the same key, and for the lock, before it runs the handler
   * itself.
   */
  lockTimeout(timeout: Duration): this {
    this.#lockTimeout = timeout
    return this
  }

  /** Mutual exclusion across the replicas sharing the store, or a token to resolve one, such as `DistLock`. */
  lock(lock: HTTPCacheLock | InjectionToken<HTTPCacheLock>): this {
    this.#lock = lock
    return this
  }

  /**
   * The query parameters the default store key carries, for every route that does not list its own. `[]` leaves the
   * query out.
   */
  varyByQuery(names: readonly string[]): this {
    this.#varyByQuery = names
    return this
  }

  /** The largest payload stored, such as `1 * MiB`; a larger response goes out and is not stored. */

  maxEntrySize(size: ByteSize): this {
    this.#maxEntrySize = size
    return this
  }

  [kBuild](): HTTPCachingOptions {
    return {
      store: this.#store ?? this.#config?.store,
      etagGenerator: this.#etagGenerator ?? this.#config?.etagGenerator,
      statusHeader: this.#statusHeader ?? this.#config?.statusHeader,
      observer: this.#observer ?? this.#config?.observer,
      storeTimeout: this.#storeTimeout ?? this.#config?.storeTimeout,
      lockTimeout: this.#lockTimeout ?? this.#config?.lockTimeout,
      lock: this.#lock ?? this.#config?.lock,
      varyByQuery: this.#varyByQuery ?? this.#config?.varyByQuery,
      maxEntrySize: this.#maxEntrySize ?? this.#config?.maxEntrySize,
      tagHeader: this.#tagHeader ?? this.#config?.tagHeader,
    }
  }
}
