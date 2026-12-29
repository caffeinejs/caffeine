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
  /** A cap on the summed size of the stored payloads and headers, such as `64 * MiB`. Unset, only `max` applies. */
  maxSize?: ByteSize
}

/** What {@link MemoryHTTPCacheStore} keeps under a key: the entry, and the version of each tag it was stored under. */
export interface MemoryHTTPCacheRecord {
  entry: HTTPCacheEntry
  tags: HTTPCacheTagVersions
}

/**
 * Keeps the HTTP cache in this process, so an eviction does not reach other replicas. A small counter stays for each
 * tag ever evicted: name tags from a bounded set.
 */
export class MemoryHTTPCacheStore implements HTTPCacheStore {
  readonly #cache: LRUCache<string, MemoryHTTPCacheRecord>
  readonly #generations = new Map<string, number>()

  /** Takes the options, or a pre-built `LRUCache` for the settings they do not cover. */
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
