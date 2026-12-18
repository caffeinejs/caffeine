import { randomUUID } from 'node:crypto'

import { type Duration, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type {
  HTTPCacheCallOptions,
  HTTPCacheEntry,
  HTTPCacheGetOptions,
  HTTPCachePutOptions,
  HTTPCacheRead,
  HTTPCacheStore,
  HTTPCacheTagVersions,
} from '../../http/store.js'

/** Thrown for a {@link KeyvHTTPCacheStore} that is set up in a way it cannot serve. */
export class ErrKeyvCache extends Error {
  readonly code = 'ERR_KEYV_CACHE'

  constructor(message: string) {
    super(message)
    this.name = 'ErrKeyvCache'
  }
}

const DEFAULT_PREFIX = 'caffeinejs:cache:'

/**
 * The part of a `Keyv` this store calls. A `Keyv` satisfies it, and so does a cache-manager `Cache`, whose stores
 * are `Keyv`s.
 *
 * `ttl` is required, and in milliseconds: this store always decides how long what it writes is kept, so the
 * backend's own default `ttl` never applies to an entry or a marker. A backend whose `set` takes `ttl` optionally
 * still satisfies this.
 *
 * `get` hands back `unknown` rather than the string that was stored: `Keyv.get` is a set of overloads, and
 * pinning it to a concrete signature here is what breaks on an upstream release. The reply is coerced instead.
 */
export interface KeyvHTTPCacheClient {
  get(key: string): Promise<unknown>
  set(key: string, value: string, ttl: number): Promise<unknown>
}

export interface KeyvHTTPCacheStoreOptions {
  /**
   * Put in front of every key this store writes, as given: no separator is added. Defaults to `caffeinejs:cache:`;
   * `''` puts nothing in front.
   */
  prefix?: string
  /**
   * How long a tag marker is kept: a non-negative duration. Defaults to `0`, which never expires.
   *
   * Set it to bound the marker keyspace, and keep it well above the longest `ttl` plus the longest stale window:
   * a marker that lapses takes every entry recorded under it down with it, since what they recorded no longer
   * matches, so the entries under a tag miss at least once per `tagTtl`. Keep it above the longest a handler runs too:
   * an eviction whose marker lapses first is missed by a response already being produced.
   */
  tagTtl?: Duration
}

// s status code · k payload kind (s string, b bytes) · p the payload, base64 when it is bytes · h headers ·
// t etag · l last-modified · a stored at · g the marker of each tag the entry was written under.
interface HTTPEnvelope {
  s: number
  k: 's' | 'b'
  p: string
  h: HTTPCacheEntry['headers']
  t?: string
  l?: string
  a?: number
  g?: Record<string, string>
}

/**
 * An {@link HTTPCacheStore} on a `Keyv` — or on a cache-manager `Cache`, whose stores are `Keyv`s, or on anything
 * else satisfying {@link KeyvHTTPCacheClient}.
 *
 * The cache is the caller's: this store never creates, connects or disconnects it.
 *
 * An entry is one JSON string, written whole on every put, its payload base64 when it is bytes. What a backend
 * serializes is therefore always a string, which every Keyv adapter round-trips.
 *
 * A tag is a marker: an entry records the one each of its tags had when its versions were read, and reads as absent once
 * any of them has changed. `evictByTag` writes a fresh marker per tag and touches no entry; the entry goes when
 * it is next read, overwritten, or expired. Unlike a counter a marker cannot come round again. A marker that is
 * gone — lapsed past `tagTtl`, or dropped by a backend that evicts under memory pressure — counts as changed: `put`
 * writes one for a tag that had none when its version was read, so no entry records an absent marker, and stores nothing
 * when one appeared since. An eviction of such a tag is missed in three cases: its marker is gone again before the `put`;
 * it lands while the `put` writes its own, since neither library can write only if absent; or the backend fails the `put`'s
 * read of it and reports a miss, as cache-manager does, and Keyv unless built with `throwOnErrors: true`.
 *
 * Neither cache-manager nor Keyv takes an `AbortSignal`. A call whose signal is already aborted is refused, but
 * one already issued runs to completion even after the cache has given up waiting for it.
 *
 * Both backends hide failures by default, so the cache does not report them, and a `put` can miss an eviction as above:
 * cache-manager's `get` reads a broken store as a miss, and Keyv resolves instead of rejecting unless it was
 * built with `throwOnErrors: true`.
 *
 * @throws ErrKeyvCache When `tagTtl` is not a non-negative duration.
 */
export class KeyvHTTPCacheStore implements HTTPCacheStore {
  readonly #client: KeyvHTTPCacheClient
  readonly #prefix: string
  readonly #tagTtlMs: number

  constructor(client: KeyvHTTPCacheClient, options?: KeyvHTTPCacheStoreOptions) {
    this.#client = client
    this.#prefix = options?.prefix ?? DEFAULT_PREFIX
    this.#tagTtlMs = tagTtlOf(options?.tagTtl)
  }

  // The entry and the markers of the named tags are read together. Only a tag the entry carries that the call
  // did not name costs a second batch.
  async get(key: string, options?: HTTPCacheGetOptions): Promise<HTTPCacheRead> {
    options?.signal?.throwIfAborted()

    const named = options?.tags ?? []
    const [raw, ...markers] = await Promise.all([
      this.#client.get(this.#entryKey(key)),
      ...named.map(tag => this.#client.get(this.#tagKey(tag))),
    ])
    const versions: HTTPCacheTagVersions = new Map(named.map((tag, i) => [tag, marker(markers[i])]))

    if (raw === null || raw === undefined) {
      return { versions }
    }

    const envelope = JSON.parse(String(raw)) as HTTPEnvelope
    const recorded = envelope.g
    if (recorded !== undefined) {
      let current = versions
      const unnamed = Object.keys(recorded).filter(tag => !versions.has(tag))
      if (unnamed.length > 0) {
        const more = await Promise.all(unnamed.map(tag => this.#client.get(this.#tagKey(tag))))
        current = new Map([...versions, ...unnamed.map((tag, i) => [tag, marker(more[i])] as const)])
      }

      for (const tag in recorded) {
        if (recorded[tag] !== current.get(tag)) {
          return { versions }
        }
      }
    }

    return { entry: decodeEntry(envelope), versions }
  }

  // A ttl of 0 means "never expires" to both backends, so a ttl that is not positive must not reach one — and
  // nothing is read for it either.
  async put(key: string, entry: HTTPCacheEntry, options: HTTPCachePutOptions): Promise<void> {
    options.signal?.throwIfAborted()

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
    }

    await this.#client.set(this.#entryKey(key), JSON.stringify(envelopeOf(entry, markers)), ms)
  }

  async evictByTag(tags: string | readonly string[], options?: HTTPCacheCallOptions): Promise<void> {
    options?.signal?.throwIfAborted()

    const list = typeof tags === 'string' ? [tags] : tags
    if (list.length === 0) {
      return
    }

    await Promise.all(list.map(tag => this.#client.set(this.#tagKey(tag), randomUUID(), this.#tagTtlMs)))
  }

  // A tag with no marker when its version was read gets one now. One that appeared since may be an eviction's, so the
  // entry is left out: `undefined`.
  async #markersOf(versions: HTTPCacheTagVersions): Promise<Record<string, string> | undefined> {
    const markers = await Promise.all(
      Array.from(versions, async ([tag, version]): Promise<[string, string] | undefined> => {
        if (version !== undefined) {
          return [tag, version]
        }

        const tagKey = this.#tagKey(tag)
        if (marker(await this.#client.get(tagKey)) !== undefined) {
          return undefined
        }

        const created = randomUUID()
        await this.#client.set(tagKey, created, this.#tagTtlMs)

        return [tag, created]
      }),
    )

    return markers.includes(undefined) ? undefined : Object.fromEntries(markers as [string, string][])
  }

  // `e:` entries and `t:` tag markers. Without the split an entry and a tag of the same name share a key.
  #entryKey(key: string): string {
    return `${this.#prefix}e:${key}`
  }

  #tagKey(tag: string): string {
    return `${this.#prefix}t:${tag}`
  }
}

function tagTtlOf(tagTtl: Duration | undefined): number {
  if (tagTtl === undefined) {
    return 0
  }

  // Checked before rounding: a negative fraction of a millisecond would round to 0, which means never expires.
  if (!(Number.isFinite(tagTtl) && tagTtl >= 0)) {
    throw new ErrKeyvCache(
      errMessage(
        `Cannot create a Keyv cache with the tagTtl "${formatDuration(tagTtl)}": it is not a non-negative duration`,
      )
        .solutions(
          'Write tagTtl as a Duration, such as 1 * Hour',
          'Leave tagTtl unset, or set it to 0, for markers that never expire',
        )
        .reference('@caffeinejs/caching', ErrKeyvCache)
        .build(),
    )
  }

  return Math.ceil(tagTtl)
}

// An absent marker — never written, lapsed, or dropped by the backend — reads as `undefined`, which no entry
// records. Markers are written as strings, so a value of any other type reads as absent too.
function marker(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function envelopeOf(entry: HTTPCacheEntry, markers: Record<string, string> | undefined): HTTPEnvelope {
  const payload = entry.payload
  const text = typeof payload === 'string'

  return {
    s: entry.statusCode,
    k: text ? 's' : 'b',
    p: text ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('base64'),
    h: entry.headers,
    t: entry.etag,
    l: entry.lastModified,
    a: entry.storedAt,
    g: markers,
  }
}

function decodeEntry(envelope: HTTPEnvelope): HTTPCacheEntry {
  const entry: HTTPCacheEntry = {
    payload: envelope.k === 'b' ? Buffer.from(envelope.p, 'base64') : envelope.p,
    statusCode: envelope.s,
    headers: envelope.h,
  }

  if (envelope.t !== undefined) {
    entry.etag = envelope.t
  }
  if (envelope.l !== undefined) {
    entry.lastModified = envelope.l
  }
  if (envelope.a !== undefined) {
    entry.storedAt = envelope.a
  }

  return entry
}
