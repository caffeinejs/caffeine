import { randomUUID } from 'node:crypto'

import type { RedisClient } from 'bun'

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
 * A `put` writes one for a tag that had none when its version was read, and stores nothing when another call wrote one
 * first. An eviction in between is missed only when its marker is gone again by then.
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
    const recorded = meta.g
    if (recorded !== undefined) {
      let current = versions
      const unnamed = Object.keys(recorded).filter(tag => !versions.has(tag))
      if (unnamed.length > 0) {
        options?.signal?.throwIfAborted()
        const more = await Promise.all(unnamed.map(tag => this.#client.get(this.#tagKey(tag))))
        current = new Map([...versions, ...unnamed.map((tag, i) => [tag, more[i] ?? undefined] as const)])
      }

      for (const tag in recorded) {
        if (recorded[tag] !== current.get(tag)) {
          return { versions }
        }
      }
    }

    return { entry: decodeEntry(payload, meta), versions }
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
      markers = await this.#markersOf(options.tags)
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

  // A tag with no marker when its version was read gets one now. One that appeared since may be an eviction's, so the
  // entry is left out: `undefined`.
  async #markersOf(versions: HTTPCacheTagVersions): Promise<Record<string, string> | undefined> {
    const markers = await Promise.all(
      Array.from(versions, async ([tag, version]): Promise<[string, string] | undefined> => {
        if (version !== undefined) {
          return [tag, version]
        }

        const created = randomUUID()
        const reply = await this.#client.set(this.#tagKey(tag), created, ...this.#markerExpiry, 'NX')

        return reply === null ? undefined : [tag, created]
      }),
    )

    return markers.includes(undefined) ? undefined : Object.fromEntries(markers as [string, string][])
  }

  // The keys `RedisHTTPCacheStore` uses: both stores may share a server.
  #entryKey(key: string): string {
    return `${this.#prefix}e:${key}`
  }

  #tagKey(tag: string): string {
    return `${this.#prefix}t:${tag}`
  }
}
