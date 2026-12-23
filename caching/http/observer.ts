import type { TokenBrand } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

/** A route's cache identity, built once when the route registers and shared, frozen, by every event it emits. */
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
  /** The request carried `Range`: a stored whole response does not answer a request for part of one. */
  | 'range'
  /**
   * The request carried `If-Match` or `If-Unmodified-Since`, which the handler evaluates: a stored response would
   * answer a precondition that no longer holds with `200` instead of `412`.
   */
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
   * The response's own `Vary` names a header, other than `Origin` and `Accept-Encoding`, that the route's `vary` does not
   * list. Or, on a route without its own `key`, the response carries a content coding and the route's `vary` does not
   * list `Accept-Encoding`.
   */
  | 'uncovered-vary'
  /** The payload is larger than `maxEntrySize`. */
  | 'entry-too-large'
  /**
   * The payload is a stream the cache has no whole copy of: the client left, the source failed, its length is not its
   * `Content-Length`, it answered a `HEAD` or a `304` and was never read, or the request had waited on another's handler
   * run.
   */
  | 'stream'
  /** The response has no body: nothing to hash, nothing to replay. Not reported for a `HEAD`. */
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
   * The store key. Unbounded, and carries the request's query string and every `Vary` header value verbatim —
   * credentials included when a route varies on one. Never a metric attribute.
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
  /** `true` when the entry was past the route's `ttl` and served under `staleWhileRevalidate` or `staleIfError`. */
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

/**
 * A response handed to the store, which did not reject it. One of its tags may have changed since the request began: the
 * store may then have left the entry out, or hides it.
 */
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

/** A response the policy would have stored, left out. Nothing reached the store. */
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

/**
 * What failed: a store or lock call, or the tag header. `evict` is an eviction by tags; `lock` is an attempt on, or a
 * release of, the `HTTPCacheLock`; `tag-header` is a `tagHeader` value left out of a response.
 */
export type CacheOperation = 'get' | 'put' | 'evict' | 'lock' | 'tag-header'

/**
 * A store call that rejected, or was given up on after `storeTimeout`; a lock that rejected, or did not answer within
 * `lockTimeout`. A failed `get` was treated as a miss, a failed write or eviction was skipped, a failed lock ran the
 * handler without it. A failed release may leave the key taken until its lease lapses; it is reported when the release
 * settles, which may be after the response, and not inside the request's hook. A `tag-header` value that `format` threw
 * on, or that is not a valid field value, was left out, and the response went out without it.
 */
export interface CacheErrorEvent {
  readonly route: CacheRoute
  readonly operation: CacheOperation
  readonly error: unknown
  /** The tags an `evict` failed to evict. Absent for every other operation. */
  readonly tags?: readonly string[]
}

/**
 * Notified of what the HTTP cache did for each request on a route that declares caching.
 *
 * Every method is optional and called synchronously, inside the request's own hook, so whatever the request's
 * async context holds — an active tracing span, for one — is still current, except `onError` for a failed lock
 * release, called when the release settles, and `onStore`, `onSkip` and the `put` error of a streamed response, called
 * as its body is sent. `HTTPCaching` catches a method that
 * throws, or whose returned promise rejects, logs the first from each method on the application logger, and never
 * lets it reach the response. A returned promise is not awaited.
 *
 * Reports outcomes the cache status header does not carry: a request whose method the route does not cache, an
 * `only-if-cached` request answered `504`, a response left out of the store.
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
  /**
   * Without one, `HTTPCaching` logs these failures itself, on the application logger, at most once a minute for
   * each operation.
   */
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

/**
 * Fans each event out to `observers`, in argument order.
 *
 * The result has a method only where at least one observer implements it, read when this is called. Each
 * observer is called as a method, so a class-based one keeps its `this`. A throwing observer stops the fan-out
 * to the ones after it.
 */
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
