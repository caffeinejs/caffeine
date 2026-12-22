import type { InjectionToken } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { CacheTagHeader, ETagGenerator } from './cache_control.js'
import type { HTTPCacheLock } from './lock.js'
import type { CacheObserver } from './observer.js'
import type { HTTPCacheStore } from './store.js'

/** The default cache-status response header name, carrying HIT/MISS/STALE/BYPASS. */

export const DEFAULT_STATUS_HEADER = 'X-Cache'

/**
 * What `HTTPCaching(...)` takes: a plain options object, resolved once as the plugin registers.
 *
 * `store`, `etagGenerator`, `observer` and `lock` each accept either the value itself or an {@link InjectionToken} to
 * read it from the container at plugin-setup time — `HTTPCaching` never binds any of them into the container itself.
 */
export interface HTTPCachingOptions {
  /**
   * The store backing cached responses, or a token to resolve one from the container — `HTTPCacheStore`, for
   * a store other code injects to evict by tag. A real {@link HTTPCacheStore} instance is told apart from an
   * {@link InjectionToken} by shape: a class, a `DeferredCtor`, or a string/symbol is a token, anything else (a
   * plain object) is the store itself. Required — installing `HTTPCaching` without one throws
   * `ErrConfiguration`.
   */
  store?: HTTPCacheStore | InjectionToken<HTTPCacheStore>
  /**
   * The function hashing a payload into an `ETag`, or a token to resolve one from the container — a
   * `string`/`symbol` is a token, a `function` is the generator itself. Defaults to an internal SHA-1 hash
   * when omitted; a token that resolves to nothing throws `ErrConfiguration`.
   *
   * The default tag is strong and hashed before any content-coding. Behind `compression()`, the one tag goes out
   * with every coding.
   */
  etagGenerator?: ETagGenerator | InjectionToken<ETagGenerator>
  /** The cache-status response header name. Defaults to {@link DEFAULT_STATUS_HEADER}. */
  statusHeader?: string
  /**
   * Notified of every cache outcome on a route that declares caching, or a token to resolve one from the
   * container. Told apart from an {@link InjectionToken} by shape, the way {@link store} is. Omitted, the cache
   * hooks do no observer work at all; a token that resolves to nothing throws `ErrConfiguration`.
   */
  observer?: CacheObserver | InjectionToken<CacheObserver>
  /**
   * How long one store call may take. Past it the request goes on without the cache — a read is a miss, a write
   * or an eviction is skipped — and `observer.onError` is handed an `ErrCacheStoreTimeout`. Must be positive.
   *
   * Defaults to two seconds: a store that neither answers nor rejects, such as a client queueing commands while its
   * server is away, holds a request that long at most.
   */
  storeTimeout?: Duration
  /**
   * How long a request waits for another's handler run on the same key before running the handler itself.
   * Defaults to ten seconds. Concurrent misses for one key run the handler once: the first leads, the rest wait for
   * what it stores. `@CacheControl({ lock: false })` takes a route out of it. With `lock`, also the longest the cache
   * waits for it. A handler run whose response streams lasts until its body was sent.
   */
  lockTimeout?: Duration
  /**
   * Mutual exclusion across the replicas that share `store`, or a token to resolve one, so the misses that overlap one
   * handler run are answered by it. Omitted, the wait is in this process alone. Lock keys carry no application name:
   * applications that must not wait on each other need lock servers, or databases, of their own. Give it to one install
   * per route: two installs given the same lock on one route make each miss wait until the lock gives up or
   * `lockTimeout`. The lock's wait plus the handler run should fit in `lockTimeout`: the requests behind a replica's
   * first miss wait `lockTimeout` from that miss, whatever it waits on.
   */
  lock?: HTTPCacheLock | InjectionToken<HTTPCacheLock>
  /**
   * The query parameters a store key carries, for every route of this install that does not list its own.
   * Parameters outside the list, `utm_source` for one, do not fragment the cache. `[]` leaves the whole query
   * out; unset, the whole query counts.
   */
  varyByQuery?: readonly string[]
  /**
   * The largest payload stored, such as `1 * MiB`. A larger response goes out and is not stored, reported to
   * `observer.onSkip`. Defaults to 24 MiB. A streamed response is held in memory up to this size while it is sent.
   */
  maxEntrySize?: ByteSize
  /**
   * The response header that names each response's tags to a CDN, so that it can purge by them, such as
   * `{ name: 'Surrogate-Key' }` for Fastly. Off by default. Without a `format`, the tags are joined with a space under
   * `Surrogate-Key` and with a comma under any other name.
   *
   * Written on every response the route gives to a method it caches, whatever its status, the `304`s included, over a
   * header of that name the handler wrote. Not on an answer a hook gives before the cache runs, nor on a response that
   * the route or a `Cache-Control` the handler or a hook wrote makes private or no-store, nor to an identified client on a
   * route without `privacy`, whatever the handler writes, nor when the request named no tag. A hit carries the header of
   * the entry it serves. A value that is not a valid field value, or a `format` that throws, leaves the header out, and
   * `observer.onError` is told with the operation `tag-header`.
   *
   * The tags reach every client the CDN does not remove the header for. An eviction does not purge the CDN.
   */
  tagHeader?: CacheTagHeader
}
