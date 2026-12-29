import { randomUUID } from 'node:crypto'

import { type Duration, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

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
 * The part of a `Keyv` this store calls, which a cache-manager `Cache` satisfies too. `ttl` is in milliseconds, and `0`
 * keeps the value for good.
 */
export interface KeyvHTTPCacheClient {
  get(key: string): Promise<unknown>
  set(key: string, value: string, ttl: number): Promise<unknown>
}

export interface KeyvHTTPCacheStoreOptions {
  /** Put in front of every key as given, with no separator added. Defaults to `caffeinejs:cache:`. */
  prefix?: string
  /**
   * How long a tag marker is kept. Defaults to `0`, which never expires; keep any other value above the longest handler
   * run, or an eviction can be missed, and well above the longest `ttl` plus stale window.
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
 * Keeps the HTTP cache in a `Keyv` or a cache-manager `Cache`, which the caller creates and disconnects. Build a `Keyv`
 * with `throwOnErrors: true`: without it a failed read can hide an eviction, and the older response is served.
 *
 * @throws ErrKeyvCache when `tagTtl` is not a non-negative duration.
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
    const current = await markersHold(envelope.g, versions, async tags =>
      (await Promise.all(tags.map(tag => this.#client.get(this.#tagKey(tag))))).map(marker),
    )

    return current ? { entry: decodeEntry(envelope), versions } : { versions }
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
      markers = await markersFor(options.tags, async (tag, created) => {
        const tagKey = this.#tagKey(tag)
        if (marker(await this.#client.get(tagKey)) !== undefined) {
          return undefined
        }

        await this.#client.set(tagKey, created, this.#tagTtlMs)
        return created
      })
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
