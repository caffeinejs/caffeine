import type { InjectionToken } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { CacheTagHeader, ETagGenerator } from './cache_control.js'
import type { HTTPCacheLock } from './lock.js'
import type { CacheObserver } from './observer.js'
import type { HTTPCacheStore } from './store.js'

/** The cache status header's name unless `statusHeader` sets another. */

export const DEFAULT_STATUS_HEADER = 'X-Cache'

/**
 * What `HTTPCaching(...)` takes. `store`, `etagGenerator`, `observer` and `lock` accept a value or an
 * {@link InjectionToken} to resolve it from the container.
 */
export interface HTTPCachingOptions {
  /** The store of the cached responses, or a token to resolve one, such as `HTTPCacheStore`. Required. */
  store?: HTTPCacheStore | InjectionToken<HTTPCacheStore>
  /**
   * Hashes a payload into its `ETag`, or a `string` or `symbol` token to resolve the function by. Defaults to a SHA-1
   * hash.
   */
  etagGenerator?: ETagGenerator | InjectionToken<ETagGenerator>
  /** The cache status header's name. Defaults to `X-Cache`. */
  statusHeader?: string
  /** Told of every cache outcome, or a token to resolve one. */
  observer?: CacheObserver | InjectionToken<CacheObserver>
  /** How long one store call may take before the request goes on without the cache. Defaults to two seconds. */
  storeTimeout?: Duration
  /**
   * How long a request waits for another's handler run on the same key, and for `lock`, before it runs the handler
   * itself. Defaults to ten seconds.
   */
  lockTimeout?: Duration
  /**
   * Lets the replicas that share `store` share one handler run, or a token to resolve it, such as `DistLock`. Unset,
   * each replica makes a run of its own.
   */
  lock?: HTTPCacheLock | InjectionToken<HTTPCacheLock>
  /**
   * The query parameters the default store key carries, for every route that does not list its own; `[]` leaves the
   * query out. Unset, the whole query counts.
   */
  varyByQuery?: readonly string[]
  /**
   * The largest payload stored, such as `1 * MiB`; a larger response goes out and is not stored. Defaults to 24 MiB.
   */
  maxEntrySize?: ByteSize
  /**
   * The response header that names each response's tags to a CDN, such as `{ name: 'Surrogate-Key' }` for Fastly. The
   * tags reach every client the CDN does not remove the header for, and an eviction does not purge the CDN.
   */
  tagHeader?: CacheTagHeader
}
