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
 * An {@link HTTPCacheStore} on one Redis or Valkey server, through Bun's own client.
 *
 * The client is the caller's, a `RedisClient` from `bun`, which reaches one server and not a cluster. It is expected
 * connected, and this store never connects, closes, or reconnects it. It takes no signal: a call that is aborted sends
 * no further command, and one already handed to the client runs to completion.
 *
 * Construct the client with `{ enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 }`. By default it queues commands
 * while the server is away, so a call waits instead of rejecting, and it stops reconnecting after 20 attempts, about
 * half a minute: from then on every call rejects, even once the server is back, until something calls the client's
 * `connect()`.
 *
 * An entry is one string, its payload stored as the bytes it was given. A tag is a marker: an entry records the one
 * each of its tags had when its versions were read, and reads as absent once one of them has changed.
 * `evictByTag` is one `SET` per tag, whatever the tags cover; the entry itself goes when it is next overwritten
 * or expires. No command names more than one key, and nothing walks the keyspace.
 *
 * One marker stays on the server for each tag, for good unless `tagTtl` is set. A marker that is gone — lapsed past
 * `tagTtl`, or dropped under an `allkeys-*` eviction policy — counts as changed, and hides every entry under its tag.
 * A `put` writes one for a tag that had none when its version was read. When another `put` wrote one first it records
 * that one; when an eviction did, it stores nothing. An eviction in between is missed only when its marker is gone again
 * by then.
 *
 * It reads and evicts what a `RedisHTTPCacheStore` with the same `prefix` wrote, and the other way around.
 *
 * @throws ErrRedisCache When `prefix` holds a brace, or `tagTtl` is not a non-negative duration.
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
