import { token } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'

/** What the HTTP cache keeps of a response, and replays on a hit. */
export interface HTTPCacheEntry {
  /** Bytes come back as bytes; a store may hand back a `Buffer`. */
  payload: string | Uint8Array
  /** Status code of the stored response, replayed as is on a hit. */
  statusCode: number
  etag?: string
  lastModified?: string
  /** Epoch milliseconds when the entry was stored; the `Age` header and every freshness decision read it. */
  storedAt?: number
  headers: Record<string, string | string[]>
}

export interface HTTPCacheCallOptions {
  /**
   * Aborted, the call stops what it can and rejects. A store that cannot stop the work it started may ignore
   * it, except that a call made with a signal already aborted rejects without doing anything.
   */
  signal?: AbortSignal
}

/**
 * The version of each tag a read named, as the store held it. Opaque: handed back to {@link HTTPCacheStore.put} as is.
 * `undefined` for a tag the store holds no version of yet.
 */
export type HTTPCacheTagVersions = ReadonlyMap<string, string | undefined>

/** What {@link HTTPCacheStore.get} answers. */
export interface HTTPCacheRead {
  /** Left out for a key that is absent, past its `ttl`, or carrying a tag evicted since it was stored. */
  entry?: HTTPCacheEntry
  /**
   * One version for each of the `tags` the read named, with or without an entry, and none for a tag it did not name.
   */
  versions: HTTPCacheTagVersions
}

export interface HTTPCacheGetOptions extends HTTPCacheCallOptions {
  /** The tags to answer the versions of. Which entry is answered never depends on it. */
  tags?: readonly string[]
}

export interface HTTPCachePutOptions extends HTTPCacheCallOptions {
  /** How long the entry is kept. One that is not positive stores nothing. */
  ttl: Duration
  /**
   * The tags {@link HTTPCacheStore.evictByTag} reaches the entry by, with the versions a `get` answered before the
   * response was produced: an eviction since then hides the entry.
   */
  tags?: HTTPCacheTagVersions
}

/**
 * The store behind the HTTP cache.
 *
 * Pass an instance to `HTTPCaching`, or bind one under the token of the same name and pass it — then any
 * service can inject the store and evict by tag itself.
 *
 * A rejection never fails a request: the HTTP cache treats a failed `get` as a miss and skips a failed `put` or
 * eviction, reporting it to `CacheObserver.onError`.
 */
export interface HTTPCacheStore {
  /** Gives no tag a version: one that has none stays without until a `put` or an eviction. */
  get(key: string, options?: HTTPCacheGetOptions): Promise<HTTPCacheRead>

  /** May resolve without storing an entry one of whose tags changed since its versions were read. */
  put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions): Promise<void>

  /**
   * Hides every entry stored with any of `tags`, and every one put later under versions read before this call, save for
   * the cases a store documents. A tag nothing was stored under is not an error.
   */
  evictByTag(tags: string | readonly string[], options?: HTTPCacheCallOptions): Promise<void>
}

/**
 * DI key for the {@link HTTPCacheStore}, for an application that binds its store and hands the token to
 * `.use(HTTPCaching(b => b.store(HTTPCacheStore)))`. Bound that way, a service injects the store and evicts
 * by tag itself. `HTTPCaching` never binds this key.
 */
export const HTTPCacheStore = token<HTTPCacheStore>(Symbol.for('@caffeinejs/caching:http_cache_store'))
