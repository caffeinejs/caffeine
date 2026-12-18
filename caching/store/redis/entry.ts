import { type Duration, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { HTTPCacheEntry } from '../../http/store.js'

// What the Redis stores share. It loads no Redis client, so each store needs only its own.

/** Thrown for a Redis HTTP cache store that is set up, or called, in a way it cannot serve. */
export class ErrRedisCache extends Error {
  readonly code = 'ERR_REDIS_CACHE'

  constructor(message: string) {
    super(message)
    this.name = 'ErrRedisCache'
  }
}

export interface RedisHTTPCacheStoreOptions {
  /**
   * Put in front of every key this store writes, as given: no separator is added. Defaults to `caffeinejs:cache:`;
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

const DEFAULT_PREFIX = 'caffeinejs:cache:'

export function prefixOf(prefix: string = DEFAULT_PREFIX): string {
  // Redis hashes the first `{...}` of a key, so a brace would decide the slot.
  if (prefix.includes('{') || prefix.includes('}')) {
    throw new ErrRedisCache(
      errMessage(`Cannot create a Redis cache with the prefix "${prefix}": it holds a brace`)
        .reference('@caffeinejs/caching', ErrRedisCache)
        .build(),
    )
  }

  return prefix
}

export function tagTtlOf(tagTtl: Duration | undefined): Duration {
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

// The metadata as one line of JSON, then the payload as it is. `JSON.stringify` escapes every newline it is given, so
// the first one always ends the metadata.
export function encodeEntry(entry: HTTPCacheEntry, markers: Record<string, string> | undefined): string | Buffer {
  const payload = entry.payload
  const meta: HTTPMeta = {
    s: entry.statusCode,
    k: typeof payload === 'string' ? 's' : 'b',
    h: entry.headers,
    t: entry.etag,
    l: entry.lastModified,
    a: entry.storedAt,
    g: markers,
  }
  const line = `${JSON.stringify(meta)}\n`

  return typeof payload === 'string' ? line + payload : Buffer.concat([Buffer.from(line), payload])
}

/** The metadata of a stored entry, and its payload still as bytes: an entry whose markers changed is never decoded. */
export function splitEntry(stored: Buffer): { meta: HTTPMeta; payload: Buffer } {
  const metaEnd = stored.indexOf('\n')

  return {
    meta: JSON.parse(stored.toString('utf8', 0, metaEnd)) as HTTPMeta,
    payload: stored.subarray(metaEnd + 1),
  }
}

export function decodeEntry(payload: Buffer, meta: HTTPMeta): HTTPCacheEntry {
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
