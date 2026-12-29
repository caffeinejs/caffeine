import type { TokenBrand } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

/** The route an event comes from. */
export interface CacheRoute {
  /** The methods the route registered under, joined with `|`: `GET`, `HEAD`, `GET|POST`. */
  readonly method: string
  /** The registered path pattern, prefix included — `/api/pets/:id`, never the request URL. */
  readonly url: string
  /** `PetsController.findOne`. Absent on an unnamed group or route. */
  readonly handler?: string
}

/** Why a request on a cached route was not answered from the cache, whatever the cache holds. */
export type CacheBypassReason =
  /** The request method is not one of the route's cacheable `methods`. */
  | 'method'
  /** The route declared `@CacheControl(false)`. */
  | 'disabled'
  /** The route declared `privacy: 'private'`, and not `storeIdentified`. */
  | 'private'
  /** The request carried `Authorization` and the route does not store identified clients' responses. */
  | 'authorization'
  /**
   * The request was authenticated by other means, a session cookie for one, and the route does not store identified
   * clients' responses.
   */
  | 'authenticated'
  /** The route varies on `*`, which no stored response can match. */
  | 'vary-any'
  /** The request carried `Range`. */
  | 'range'
  /** The request carried `If-Match` or `If-Unmodified-Since`, which only the handler evaluates. */
  | 'precondition'
  | 'no-cache'
  | 'no-store'
  | 'max-age-0'
  | 'pragma-no-cache'

/** Why the cache had no response to serve. */
export type CacheMissReason =
  /** Nothing is stored under the key. */
  | 'absent'
  /** An entry is stored, but it is older than the request's `max-age` allows, or fresher for less than its `min-fresh` asks. */
  | 'stale-for-request'

  /** The store handed back an entry older than the route's `ttl`. */
  | 'expired'
  /** Nothing the request accepts is stored and it said `only-if-cached`, so it was answered `504`. */
  | 'only-if-cached'
  /** The request waited on another's handler run, which stored nothing it could use, so it ran the handler itself. */
  | 'not-coalesced'
  /** The entry stored is in a content coding the request's `Accept-Encoding` does not accept. */
  | 'unacceptable-coding'

/** Why a response the policy would have stored was left out. */
export type CacheSkipReason =
  /** The response set a cookie and the route did not declare itself public. */
  | 'set-cookie'
  /**
   * The response's `Vary` names a header, other than `Origin` and `Accept-Encoding`, that the route's `vary` does not
   * list, or the default key does not tell its content coding apart.
   */
  | 'uncovered-vary'
  /** The payload is larger than `maxEntrySize`. */
  | 'entry-too-large'
  /** The payload is a stream the cache has no whole copy of, such as one the client left before its end. */
  | 'stream'
  /** The response has no body. Not reported for a `HEAD`. */
  | 'empty'
  /** The route has tags, and the store did not answer their versions before the handler ran. */
  | 'unknown-tag-versions'

export interface CacheBypassEvent {
  readonly route: CacheRoute
  readonly reason: CacheBypassReason
}

export interface CacheMissEvent {
  readonly route: CacheRoute
  /**
   * The store key, which can hold the request's query string and `Vary` header values, credentials included when a
   * route varies on one. Never use it as a metric attribute.
   */
  readonly key: string
  readonly reason: CacheMissReason
}

export interface CacheHitEvent {
  readonly route: CacheRoute
  /** The store key; see {@link CacheMissEvent.key}. */
  readonly key: string
  /** `true` when the hit was answered `304`, `false` when the stored body was served. */
  readonly revalidated: boolean
  /**
   * Apparent age of the served entry, a whole number of seconds as the `Age` header carries it. `0` when the store
   * did not record `storedAt`.
   */
  readonly age: Duration
  /** `true` when the request waited on another's handler run and was served what it stored. */
  readonly coalesced: boolean
  /** `true` when the entry was past the route's `ttl`. */
  readonly stale: boolean
}

/** A `5xx` the handler produced, replaced by a stale entry under `staleIfError`. Nothing was stored. */
export interface CacheStaleIfErrorEvent {
  readonly route: CacheRoute
  /** The store key; see {@link CacheMissEvent.key}. */
  readonly key: string
  /** Apparent age of the entry served, a whole number of seconds as the `Age` header carries it. */
  readonly age: Duration
  /** The status the handler answered with. */
  readonly replaced: number
}

/** A response the store took. An eviction since the request began may already hide it. */
export interface CacheStoreEvent {
  readonly route: CacheRoute
  /** The store key; see {@link CacheMissEvent.key}. */
  readonly key: string
  /** The size of the payload, headers excluded. */
  readonly size: ByteSize
  /** The route's `ttl`. */
  readonly ttl: Duration
  /** The tags the response was stored under, when the route declares any. */
  readonly tags?: readonly string[]
}

/** A response the policy would have stored, left out. */
export interface CacheSkipEvent {
  readonly route: CacheRoute
  /** The store key; see {@link CacheMissEvent.key}. */
  readonly key: string
  readonly reason: CacheSkipReason
  /** The size of the payload that was not stored. Absent for a stream. */
  readonly size?: ByteSize
}

/** An eviction a mutating request performed: every entry under any of `tags`, from any route. */
export interface CacheInvalidateEvent {
  readonly route: CacheRoute
  readonly tags: readonly string[]
}

/** What failed: a store call, a call on the `HTTPCacheLock`, or the value of the `tagHeader`. */
export type CacheOperation = 'get' | 'put' | 'evict' | 'lock' | 'tag-header'

/**
 * A store or lock call that failed or timed out, or a `tagHeader` value left out of a response. The request goes on
 * without it.
 */
export interface CacheErrorEvent {
  readonly route: CacheRoute
  readonly operation: CacheOperation
  readonly error: unknown
  /** The tags an `evict` failed to evict. Absent for every other operation. */
  readonly tags?: readonly string[]
}

/**
 * Told what the HTTP cache did on the routes that declare caching or invalidation. Every method is optional, and a
 * returned promise is not awaited.
 */
export interface CacheObserver {
  onHit?(event: CacheHitEvent): void
  onMiss?(event: CacheMissEvent): void
  onBypass?(event: CacheBypassEvent): void
  onStore?(event: CacheStoreEvent): void
  onSkip?(event: CacheSkipEvent): void
  onInvalidate?(event: CacheInvalidateEvent): void
  /** A miss already reported, whose `5xx` a stale entry then replaced. Not a second hit. */
  onStaleIfError?(event: CacheStaleIfErrorEvent): void
  /** Without one, `HTTPCaching` logs these failures itself, at a limited rate. */
  onError?(event: CacheErrorEvent): void
}

// Cast, not `token<CacheObserver>(...)`: `token` refuses a type whose members are all optional.
/**
 * A key to bind a {@link CacheObserver} under, then hand to `HTTPCaching(b => b.observer(CacheObserver))`.
 * `HTTPCaching` never binds it.
 */
export const CacheObserver = Symbol.for('@caffeinejs/caching:cache_observer') as symbol & TokenBrand<CacheObserver>

// Written as a `Record` over the interface's keys, so a method added to `CacheObserver` and not here fails to
// compile instead of being silently dropped by whatever iterates this list.
const methods: Record<keyof CacheObserver, true> = {
  onHit: true,
  onMiss: true,
  onBypass: true,
  onStore: true,
  onSkip: true,
  onInvalidate: true,
  onStaleIfError: true,
  onError: true,
}

/** Every {@link CacheObserver} method name. */
export const observerMethods = Object.keys(methods) as readonly (keyof CacheObserver)[]

/** Fans each event out to `observers`, in argument order. One that throws keeps the event from those after it. */
export function composeObservers(...observers: readonly CacheObserver[]): CacheObserver {
  const composed: Record<string, (event: unknown) => void> = {}

  for (const method of observerMethods) {
    const members = observers.filter(observer => observer[method] !== undefined)
    if (members.length === 0) {
      continue
    }

    composed[method] = event => {
      for (const member of members) {
        ;(member[method] as (this: CacheObserver, event: unknown) => void).call(member, event)
      }
    }
  }

  return composed as CacheObserver
}
