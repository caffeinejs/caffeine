import { randomUUID } from 'node:crypto'

import { type Duration, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import { RESP_TYPES } from '@redis/client'

import type {
  HTTPCacheCallOptions,
  HTTPCacheEntry,
  HTTPCacheGetOptions,
  HTTPCachePutOptions,
  HTTPCacheRead,
  HTTPCacheStore,
  HTTPCacheTagVersions,
} from '../../http/store.js'

/** Thrown for a {@link RedisHTTPCacheStore} that is set up, or called, in a way it cannot serve. */
export class ErrRedisCache extends Error {
  readonly code = 'ERR_REDIS_CACHE'

  constructor(message: string) {
    super(message)
    this.name = 'ErrRedisCache'
  }
}

const DEFAULT_PREFIX = 'caffeine:cache:'

// p the payload, as the bytes it was given · m everything else about the entry, as JSON. Both are written on
// every put: HSETEX leaves a field it does not name in place, so an entry made of a fixed set of fields can
// never inherit one from the entry it replaces.
const FIELDS = ['p', 'm']

type BufferMapping = { [RESP_TYPES.BLOB_STRING]: typeof Buffer }

// One view whose bulk replies are Buffers, so a payload comes back as the bytes that went in.
const BUFFER_MAPPING: BufferMapping = { [RESP_TYPES.BLOB_STRING]: Buffer }

/** The commands {@link RedisHTTPCacheStore} sends. Every one of them names a single key. */
export interface RedisHTTPCacheCommands {
  get(key: string): Promise<unknown>
  hmGet(key: string, fields: string[]): Promise<unknown>
  hSetEx(
    key: string,
    fields: Record<string, string | Buffer>,
    options: { expiration: { type: 'PX'; value: number } },
  ): Promise<unknown>
  /** Answers `null` when `condition` is `NX` and the key exists. */
  set(
    key: string,
    value: string,
    options?: { expiration?: { type: 'PX'; value: number }; condition?: 'NX' },
  ): Promise<unknown>
}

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

export interface RedisHTTPCacheStoreOptions {
  /**
   * Put in front of every key this store writes, as given: no separator is added. Defaults to `caffeine:cache:`;
   * `''` puts nothing in front. May not hold `{` or `}`.
   */
  prefix?: string
  /**
   * How long a tag marker is kept: a non-negative duration. Defaults to `0`, which never expires.
   *
   * Set it to bound how many markers the server holds, and keep it well above the longest `ttl` plus the longest stale
   * window: a marker that lapses takes every entry recorded under it down with it, since what they recorded no longer
   * matches, so the entries under a tag miss at least once per `tagTtl`. Keep it above the longest a handler runs too:
   * an eviction whose marker lapses first is missed by a response already being produced.
   */
  tagTtl?: Duration
}

// s status code · k payload kind (s string, b bytes) · h headers · t etag · l last-modified · a stored at ·
// g the marker of each tag the entry was written under.
interface HTTPMeta {
  s: number
  k: 's' | 'b'
  h: HTTPCacheEntry['headers']
  t?: string
  l?: string
  a?: number
  g?: Record<string, string>
}

/**
 * An {@link HTTPCacheStore} on one Redis or Valkey server, or on a cluster of them.
 *
 * The client is the caller's, from `createClient()` or `createCluster()`: it is expected connected, and this
 * store never connects, closes, or reconnects it.
 *
 * Needs Redis 8.0 or Valkey 9.0: an entry is written with `HSETEX`, and an older server rejects every write.
 *
 * An entry is one hash, its payload stored as the bytes it was given. A tag is a marker: an entry records the one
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
 * Versions of this store that kept counters cannot evict under a marker: give it a `prefix` they do not use.
 *
 * @throws ErrRedisCache When `prefix` holds a brace, or `tagTtl` is not a non-negative duration.
 */
export class RedisHTTPCacheStore implements HTTPCacheStore {
  readonly #client: RedisHTTPCacheClient
  readonly #view: RedisHTTPCacheView
  readonly #prefix: string
  readonly #markerExpiry: { expiration?: { type: 'PX'; value: number } }

  constructor(client: RedisHTTPCacheClient, options?: RedisHTTPCacheStoreOptions) {
    this.#prefix = options?.prefix ?? DEFAULT_PREFIX

    // Redis hashes the first `{...}` of a key, so a brace would decide the slot.
    if (hasBrace(this.#prefix)) {
      throw new ErrRedisCache(
        errMessage(`Cannot create a Redis cache with the prefix "${this.#prefix}": it holds a brace`)
          .reference('@caffeinejs/caching', ErrRedisCache)
          .build(),
      )
    }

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
    const [fields, ...markers] = await Promise.all([
      commands.hmGet(this.#entryKey(key), FIELDS),
      ...named.map(tag => commands.get(this.#tagKey(tag))),
    ])
    const versions: HTTPCacheTagVersions = new Map(named.map((tag, i) => [tag, text(markers[i])]))

    const [payload, meta] = fields as (Buffer | null)[]
    if (payload === null || payload === undefined || meta === null || meta === undefined) {
      return { versions }
    }

    const parsed = JSON.parse(meta.toString()) as HTTPMeta
    const recorded = parsed.g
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

    return { entry: decodeEntry(payload, parsed), versions }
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

    // Both fields on every put: HSETEX leaves a field it does not name in place, so an entry made of a fixed set
    // of fields can never inherit one from the entry it replaces.
    await commands.hSetEx(
      this.#entryKey(key),
      { p: payloadOf(entry), m: JSON.stringify(httpMetaOf(entry, markers)) },
      { expiration: { type: 'PX', value: ms } },
    )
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

function hasBrace(value: string): boolean {
  return value.includes('{') || value.includes('}')
}

function tagTtlOf(tagTtl: Duration | undefined): number {
  if (tagTtl === undefined) {
    return 0
  }

  // Checked before rounding: a negative fraction of a millisecond would round to 0, which means never expires.
  if (!(Number.isFinite(tagTtl) && tagTtl >= 0)) {
    throw new ErrRedisCache(
      errMessage(
        `Cannot create a Redis cache with the tagTtl "${formatDuration(tagTtl)}": it is not a non-negative duration`,
      )
        .solutions(
          'Write tagTtl as a Duration, such as 1 * Hour',
          'Leave tagTtl unset, or set it to 0, for markers that never expire',
        )
        .reference('@caffeinejs/caching', ErrRedisCache)
        .build(),
    )
  }

  return Math.ceil(tagTtl)
}

function text(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined
  }

  return Buffer.isBuffer(value) ? value.toString() : String(value)
}

function httpMetaOf(entry: HTTPCacheEntry, markers: Record<string, string> | undefined): HTTPMeta {
  return {
    s: entry.statusCode,
    k: typeof entry.payload === 'string' ? 's' : 'b',
    h: entry.headers,
    t: entry.etag,
    l: entry.lastModified,
    a: entry.storedAt,
    g: markers,
  }
}

// The bytes as a `Buffer` over the same memory, which is what the client sends as a bulk string.
function payloadOf(entry: HTTPCacheEntry): string | Buffer {
  const payload = entry.payload
  return typeof payload === 'string' ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
}

function decodeEntry(payload: Buffer, meta: HTTPMeta): HTTPCacheEntry {
  const entry: HTTPCacheEntry = {
    payload: meta.k === 'b' ? payload : payload.toString(),
    statusCode: meta.s,
    headers: meta.h,
  }

  if (meta.t !== undefined) {
    entry.etag = meta.t
  }
  if (meta.l !== undefined) {
    entry.lastModified = meta.l
  }
  if (meta.a !== undefined) {
    entry.storedAt = meta.a
  }

  return entry
}
