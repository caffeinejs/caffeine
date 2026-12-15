import type { ByteSize } from '@caffeinejs/std/bytes'
import { LRUCache } from 'lru-cache'

import type {
  HTTPCacheCallOptions,
  HTTPCacheEntry,
  HTTPCacheGetOptions,
  HTTPCachePutOptions,
  HTTPCacheRead,
  HTTPCacheStore,
  HTTPCacheTagVersions,
} from '../../http/store.js'

// Rough byte size of an entry: the payload plus its stored headers (etag/last-modified included).
function entrySize(entry: HTTPCacheEntry): number {
  const payloadBytes = typeof entry.payload === 'string' ? Buffer.byteLength(entry.payload) : entry.payload.length
  let headerBytes = 0
  for (const [k, v] of Object.entries(entry.headers)) {
    headerBytes += k.length
    if (typeof v === 'string') {
      headerBytes += v.length
    } else {
      for (const item of v) {
        headerBytes += item.length
      }
    }
  }

  return payloadBytes + headerBytes + (entry.etag?.length ?? 0) + (entry.lastModified?.length ?? 0) + 1
}

export interface MemoryHTTPCacheStoreOptions {
  /** Maximum number of entries kept. Defaults to 500. */
  max?: number
  /**
   * Optional cap on the total size of stored entries, such as `64 * MiB`. When set, the store evicts
   * least-recently-used entries once the summed size of stored payloads (plus their headers) exceeds this budget.
   * The constructor throws a `TypeError` for one that is not a whole number of bytes above zero.
   */
  maxSize?: ByteSize
}

/** What {@link MemoryHTTPCacheStore} keeps under a key: the entry, and the version of each tag it was stored under. */
export interface MemoryHTTPCacheRecord {
  entry: HTTPCacheEntry
  tags: HTTPCacheTagVersions
}

/**
 * An {@link HTTPCacheStore} in this process, on an `lru-cache`.
 *
 * A tag is a generation counter: an entry records the one each of its tags had when its versions were read, and
 * reads as absent once any of them has moved on. `evictByTag` moves the counter and touches no entry; the entry
 * goes when it is next read, overwritten, or expired. One small counter stays for each tag ever evicted.
 */
export class MemoryHTTPCacheStore implements HTTPCacheStore {
  readonly #cache: LRUCache<string, MemoryHTTPCacheRecord>
  readonly #generations = new Map<string, number>()

  /**
   * Takes either {@link MemoryHTTPCacheStoreOptions}, or a pre-built `LRUCache` to use as-is — for eviction
   * settings the options do not expose (`ttlAutopurge`, a custom `dispose`, and the rest of `lru-cache`'s own).
   */
  constructor(options?: MemoryHTTPCacheStoreOptions | LRUCache<string, MemoryHTTPCacheRecord>) {
    if (options instanceof LRUCache) {
      this.#cache = options
      return
    }

    this.#cache =
      options?.maxSize !== undefined
        ? new LRUCache({ max: options.max ?? 500, maxSize: options.maxSize, sizeCalculation: recordSize })
        : new LRUCache({ max: options?.max ?? 500 })
  }

  async get(key: string, options?: HTTPCacheGetOptions): Promise<HTTPCacheRead> {
    options?.signal?.throwIfAborted()

    const versions: HTTPCacheTagVersions = new Map(options?.tags?.map(tag => [tag, this.#version(tag)]))
    const record = this.#cache.get(key)
    if (record === undefined) {
      return { versions }
    }

    for (const [tag, version] of record.tags) {
      if (version !== this.#version(tag)) {
        this.#cache.delete(key)
        return { versions }
      }
    }

    return { entry: record.entry, versions }
  }

  // `lru-cache` reads a ttl of 0 as "never expires", so a ttl that is not positive must not reach it.
  async put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions): Promise<void> {
    options.signal?.throwIfAborted()

    const ms = options.ttl
    if (!(ms > 0) || !Number.isFinite(ms)) {
      return
    }

    // A copy: what the caller does with its map afterwards is not the entry's.
    this.#cache.set(key, { entry, tags: new Map(options.tags) }, { ttl: ms })
  }

  async evictByTag(tags: string | readonly string[], options?: HTTPCacheCallOptions): Promise<void> {
    options?.signal?.throwIfAborted()

    for (const tag of typeof tags === 'string' ? [tags] : tags) {
      this.#generations.set(tag, (this.#generations.get(tag) ?? 0) + 1)
    }
  }

  #version(tag: string): string | undefined {
    return this.#generations.get(tag)?.toString()
  }
}

function recordSize(record: MemoryHTTPCacheRecord): number {
  let tagBytes = 0
  for (const tag of record.tags.keys()) {
    tagBytes += tag.length + 8
  }

  return entrySize(record.entry) + tagBytes
}
