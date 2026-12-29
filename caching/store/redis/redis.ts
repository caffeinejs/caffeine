import { randomUUID } from 'node:crypto'

import { RESP_TYPES, type RedisClientType } from '@redis/client'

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
import { type RedisHTTPCacheStoreOptions, decodeEntry, encodeEntry, prefixOf, splitEntry, tagTtlOf } from './entry.js'

type BufferMapping = { [RESP_TYPES.BLOB_STRING]: typeof Buffer }

// One view whose bulk replies are Buffers, so a payload comes back as the bytes that went in.
const BUFFER_MAPPING: BufferMapping = { [RESP_TYPES.BLOB_STRING]: Buffer }

/** The commands {@link RedisHTTPCacheStore} sends, as node-redis types them. */
export type RedisHTTPCacheCommands = Pick<RedisClientType<{}, {}, {}, 3, BufferMapping>, 'get' | 'set'>

/** What `withTypeMapping` hands back: the commands, and on a single-server client a way to bind a signal to them. */
export interface RedisHTTPCacheView extends RedisHTTPCacheCommands {
  withAbortSignal?(signal: AbortSignal): RedisHTTPCacheCommands
}

/**
 * The part of a node-redis client this store calls. A client from `createClient()` or from `createCluster()` satisfies
 * it.
 */
export interface RedisHTTPCacheClient {
  withTypeMapping(typeMapping: BufferMapping): RedisHTTPCacheView
  // node-redis answers Buffers here too, but its types leave the mapping out of what this method returns.
  withCommandOptions(options: {
    typeMapping: BufferMapping
    abortSignal: AbortSignal
  }): RedisHTTPCacheCommands | Pick<RedisClientType<{}, {}, {}, 3, {}>, 'get' | 'set'>
}

/**
 * Keeps the HTTP cache on a Redis or Valkey server or cluster, with a client the caller connects and closes. Build the
 * client with `disableOfflineQueue: true`, or requests wait while the server is away.
 *
 * @throws ErrRedisCache when `prefix` holds a brace, or `tagTtl` is not a non-negative duration.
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
    const current = await markersHold(meta.g, versions, async tags =>
      (await Promise.all(tags.map(tag => commands.get(this.#tagKey(tag))))).map(text),
    )

    return current ? { entry: decodeEntry(payload, meta), versions } : { versions }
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
      markers = await markersFor(options.tags, async (tag, marker) => {
        const tagKey = this.#tagKey(tag)
        if ((await commands.set(tagKey, marker, { ...this.#markerExpiry, condition: 'NX' })) !== null) {
          return marker
        }

        return text(await commands.get(tagKey))
      })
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
