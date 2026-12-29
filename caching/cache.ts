import type { Duration } from '@caffeinejs/std/duration'

export interface CacheEntry {
  payload: string | Buffer
  statusCode: number
  etag?: string
  lastModified?: string
  /** Epoch milliseconds when the entry was stored. */
  storedAt?: number
  headers: Record<string, string | string[]>
}

/** One entry of a {@link Cache.putMany} batch. */
export interface CachePutItem {
  key: string
  entry: CacheEntry
  ttl: Duration
}

/** A general-purpose cache contract. The HTTP cache does not run on it: it takes an `HTTPCacheStore`. */
export interface Cache {
  /** An entry past its `ttl` reads as `undefined`. */
  get(key: string, segment?: string): Promise<CacheEntry | undefined>

  /**
   * `result[i]` is the entry for `keys[i]`: the result is as long as `keys`, duplicates included, and holds
   * `undefined` where a key is absent or past its `ttl`.
   */
  getMany(keys: string[], segment?: string): Promise<(CacheEntry | undefined)[]>

  /** @param ttl - Positive. One that is not stores nothing. */
  put(key: string, entry: CacheEntry, ttl: Duration, segment?: string): Promise<void>

  /**
   * Writes every item into `segment`, each with its own `ttl`. It is not atomic: a rejection does not say which items
   * were written.
   */
  putMany(items: CachePutItem[], segment?: string): Promise<void>

  delete(key: string, segment?: string): Promise<void>
  deleteMany(keys: string[], segment?: string): Promise<void>

  /** Removes every entry of `segment`, or of the whole store without one, which a store may refuse. */
  clear(segment?: string): Promise<void>
}
