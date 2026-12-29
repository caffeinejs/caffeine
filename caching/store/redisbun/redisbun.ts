import { randomUUID } from 'node:crypto'

import type { RedisClient } from 'bun'

import { markersFor, markersHold } from '../../http/markers.js'
import type {
  HTTPCacheCallOptions,
  HTTPCacheEntry,
  HTTPCacheGetOptions,
  HTTPCachePutOptions,
  HTTPCacheRead,
  HTTPCacheStore,
  HTTPCacheTagVersions,
} from '../../http/store.js'
import {
  type RedisHTTPCacheStoreOptions,
  decodeEntry,
  encodeEntry,
  prefixOf,
  splitEntry,
  tagTtlOf,
} from '../redis/entry.js'

/**
 * Keeps the HTTP cache on one Redis or Valkey server through Bun's client, connected and closed by the caller. Build it
 * with `{ enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 }`, or calls can keep failing after an outage.
 *
 * @throws ErrRedisCache when `prefix` holds a brace, or `tagTtl` is not a non-negative duration.
 */
export class BunRedisHTTPCacheStore implements HTTPCacheStore {
  readonly #client: RedisClient
  readonly #prefix: string
  readonly #markerExpiry: string[]

  constructor(client: RedisClient, options?: RedisHTTPCacheStoreOptions) {
    this.#prefix = prefixOf(options?.prefix)

    const tagTtl = tagTtlOf(options?.tagTtl)
    this.#markerExpiry = tagTtl === 0 ? [] : ['PX', String(tagTtl)]
    this.#client = client
  }

  // The entry and the markers of the named tags are read together. Only a tag the entry carries that the call
  // did not name costs a second batch.
  async get(key: string, options?: HTTPCacheGetOptions): Promise<HTTPCacheRead> {
    options?.signal?.throwIfAborted()

    const named = options?.tags ?? []
    const [value, ...markers] = await Promise.all([
      this.#client.getBuffer(this.#entryKey(key)),
      ...named.map(tag => this.#client.get(this.#tagKey(tag))),
    ])
    const versions: HTTPCacheTagVersions = new Map(named.map((tag, i) => [tag, markers[i] ?? undefined]))

    if (value === null) {
      return { versions }
    }

    const { meta, payload } = splitEntry(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    const current = await markersHold(meta.g, versions, async tags => {
      options?.signal?.throwIfAborted()
      const more = await Promise.all(tags.map(tag => this.#client.get(this.#tagKey(tag))))
      return more.map(marker => marker ?? undefined)
    })

    return current ? { entry: decodeEntry(payload, meta), versions } : { versions }
  }

  async put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions): Promise<void> {
    options.signal?.throwIfAborted()

    // `PX` takes whole milliseconds.
    const ms = Math.ceil(options.ttl)
    if (!(ms > 0) || !Number.isFinite(ms)) {
      return
    }

    let markers: Record<string, string> | undefined
    if (options.tags !== undefined && options.tags.size > 0) {
      markers = await markersFor(options.tags, async (tag, marker) => {
        const tagKey = this.#tagKey(tag)
        if ((await this.#client.set(tagKey, marker, ...this.#markerExpiry, 'NX')) !== null) {
          return marker
        }

        options.signal?.throwIfAborted()

        return (await this.#client.get(tagKey)) ?? undefined
      })
      if (markers === undefined) {
        return
      }
      options.signal?.throwIfAborted()
    }

    await this.#client.set(this.#entryKey(key), encodeEntry(entry, markers), 'PX', ms)
  }

  async evictByTag(tags: string | readonly string[], options?: HTTPCacheCallOptions): Promise<void> {
    options?.signal?.throwIfAborted()

    const list = typeof tags === 'string' ? [tags] : tags
    await Promise.all(list.map(tag => this.#client.set(this.#tagKey(tag), randomUUID(), ...this.#markerExpiry)))
  }

  // The keys `RedisHTTPCacheStore` uses: both stores may share a server.
  #entryKey(key: string): string {
    return `${this.#prefix}e:${key}`
  }

  #tagKey(tag: string): string {
    return `${this.#prefix}t:${tag}`
  }
}
