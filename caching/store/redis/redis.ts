import { randomUUID } from 'node:crypto'

import { RESP_TYPES, type RedisClientType } from '@redis/client'

import type {
  HTTPCacheCallOptions,
  HTTPCacheEntry,
  HTTPCacheGetOptions,
  HTTPCachePutOptions,
  HTTPCacheRead,
  HTTPCacheStore,
  HTTPCacheTagVersions,
} from '../../http/store.js'
import { type RedisHTTPCacheStoreOptions, decodeEntry, encodeEntry, prefixOf, splitEntry, tagTtlOf } from './entry.js'

type BufferMapping = { [RESP_TYPES.BLOB_STRING]: typeof Buffer }

// One view whose bulk replies are Buffers, so a payload comes back as the bytes that went in.
const BUFFER_MAPPING: BufferMapping = { [RESP_TYPES.BLOB_STRING]: Buffer }

/** The commands {@link RedisHTTPCacheStore} sends, as node-redis types them. Every one of them names a single key. */
export type RedisHTTPCacheCommands = Pick<RedisClientType<{}, {}, {}, 3, BufferMapping>, 'get' | 'set'>

/** What `withTypeMapping` hands back: the commands, and on a single-server client a way to bind a signal to them. */
export interface RedisHTTPCacheView extends RedisHTTPCacheCommands {
  withAbortSignal?(signal: AbortSignal): RedisHTTPCacheCommands
}

/**
 * The part of a node-redis client this store calls. A client from `createClient()` and one from
 * `createCluster()` both satisfy it, imported from `@redis/client` or from `redis`, which re-exports it.
 *
 * A call with a signal binds it through `withAbortSignal` where the client has it, which keeps the client's own
 * command options. A cluster client has no `withAbortSignal`, so the signal goes through `withCommandOptions`,
 * which replaces those options: on a cluster, a call runs under the cache's `storeTimeout` and not the client's
 * command timeout.
 */
export interface RedisHTTPCacheClient {
  withTypeMapping(typeMapping: BufferMapping): RedisHTTPCacheView
  withCommandOptions(options: { typeMapping: BufferMapping; abortSignal: AbortSignal }): RedisHTTPCacheCommands
}

/**
 * An {@link HTTPCacheStore} on one Redis or Valkey server, or on a cluster of them.
 *
 * The client is the caller's, from `createClient()` or `createCluster()`: it is expected connected, and this
 * store never connects, closes, or reconnects it.
 *
 * An entry is one string, its payload stored as the bytes it was given. A tag is a marker: an entry records the one
 * each of its tags had when its versions were read, and reads as absent once one of them has changed.
 * `evictByTag` is one `SET` per tag, whatever the tags cover; the entry itself goes when it is next overwritten
 * or expires. No command names more than one key, and nothing walks the keyspace, so a cluster client needs
 * nothing more: a call's commands are sent together and spread over the cluster.
 *
 * One marker stays on the server for each tag, for good unless `tagTtl` is set. A marker that is gone — lapsed past
 * `tagTtl`, or dropped under an `allkeys-*` eviction policy — counts as changed, and hides every entry under its tag.
 * A `put` writes one for a tag that had none when its version was read, and stores nothing when another call wrote one
 * first. An eviction in between is missed only when its marker is gone again by then.
 *
 * Give it a `prefix` that no earlier version of this store used: it cannot read the hashes they kept entries in, and those
 * that kept a counter under each tag cannot evict under its markers.
 *
 * @throws ErrRedisCache When `prefix` holds a brace, or `tagTtl` is not a non-negative duration.
 */
export class RedisHTTPCacheStore implements HTTPCacheStore {
  readonly #client: RedisHTTPCacheClient
  readonly #view: RedisHTTPCacheView
  readonly #prefix: string
  readonly #markerExpiry: { expiration?: { type: 'PX'; value: number } }

  constructor(client: RedisHTTPCacheClient, options?: RedisHTTPCacheStoreOptions) {
    this.#prefix = prefixOf(options?.prefix)
    const tagTtl = tagTtlOf(options?.tagTtl)
    this.#markerExpiry = tagTtl === 0 ? {} : { expiration: { type: 'PX', value: tagTtl } }
    this.#client = client
    this.#view = client.withTypeMapping(BUFFER_MAPPING)
  }

  // The entry and the markers of the named tags are read together. Only a tag the entry carries that the call
  // did not name costs a second batch.
  async get(key: string, options?: HTTPCacheGetOptions): Promise<HTTPCacheRead> {
    options?.signal?.throwIfAborted()

    const named = options?.tags ?? []
    const commands = this.#commands(options?.signal)
    const [value, ...markers] = await Promise.all([
      commands.get(this.#entryKey(key)),
      ...named.map(tag => commands.get(this.#tagKey(tag))),
    ])
    const versions: HTTPCacheTagVersions = new Map(named.map((tag, i) => [tag, text(markers[i])]))

    if (value === null || value === undefined) {
      return { versions }
    }

    const { meta, payload } = splitEntry(typeof value === 'string' ? Buffer.from(value) : value)
    const recorded = meta.g
    if (recorded !== undefined) {
      let current = versions
      const unnamed = Object.keys(recorded).filter(tag => !versions.has(tag))
      if (unnamed.length > 0) {
        const more = await Promise.all(unnamed.map(tag => commands.get(this.#tagKey(tag))))
        current = new Map([...versions, ...unnamed.map((tag, i) => [tag, text(more[i])] as const)])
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

    const commands = this.#commands(options.signal)

    let markers: Record<string, string> | undefined
    if (options.tags !== undefined && options.tags.size > 0) {
      markers = await this.#markersOf(options.tags, commands)
      if (markers === undefined) {
        return
      }
    }

    await commands.set(this.#entryKey(key), encodeEntry(entry, markers), { expiration: { type: 'PX', value: ms } })
  }

  async evictByTag(tags: string | readonly string[], options?: HTTPCacheCallOptions): Promise<void> {
    options?.signal?.throwIfAborted()

    const list = typeof tags === 'string' ? [tags] : tags
    if (list.length === 0) {
      return
    }

    const commands = this.#commands(options?.signal)
    await Promise.all(list.map(tag => commands.set(this.#tagKey(tag), randomUUID(), this.#markerExpiry)))
  }

  // A tag with no marker when its version was read gets one now. One that appeared since may be an eviction's, so the
  // entry is left out: `undefined`.
  async #markersOf(
    versions: HTTPCacheTagVersions,
    commands: RedisHTTPCacheCommands,
  ): Promise<Record<string, string> | undefined> {
    const markers = await Promise.all(
      Array.from(versions, async ([tag, version]): Promise<[string, string] | undefined> => {
        if (version !== undefined) {
          return [tag, version]
        }

        const created = randomUUID()
        const reply = await commands.set(this.#tagKey(tag), created, { ...this.#markerExpiry, condition: 'NX' })

        return reply === null ? undefined : [tag, created]
      }),
    )

    return markers.includes(undefined) ? undefined : Object.fromEntries(markers as [string, string][])
  }

  #commands(signal: AbortSignal | undefined): RedisHTTPCacheCommands {
    if (signal === undefined) {
      return this.#view
    }

    return this.#view.withAbortSignal
      ? this.#view.withAbortSignal(signal)
      : this.#client.withCommandOptions({ typeMapping: BUFFER_MAPPING, abortSignal: signal })
  }

  // `e:` entries and `t:` tag markers. `l:` is kept free for per-key locks beside the entries they guard.
  #entryKey(key: string): string {
    return `${this.#prefix}e:${key}`
  }

  #tagKey(tag: string): string {
    return `${this.#prefix}t:${tag}`
  }
}

function text(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined
  }

  return Buffer.isBuffer(value) ? value.toString() : String(value)
}
