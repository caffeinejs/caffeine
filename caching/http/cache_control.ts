import { token } from '@caffeinejs/di'
import {
  acceptsEncoding,
  appendVary,
  ErrConfiguration,
  withholdValidators,
  type IContext,
  type Principal,
  type RouteDefinition,
  type SendPayload,
} from '@caffeinejs/http'
import { type ByteSize, MiB } from '@caffeinejs/std/bytes'
import { type Duration, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { copyStream } from './_copy_stream.js'
import { cacheRouteResolver } from './_observe.js'
import {
  applyStoredHeaders,
  assertConstraintsKeyed,
  buildCacheControl,
  defaultCacheKey,
  durationSeconds,
  generateETag,
  isNotModified,
  parseRequestCacheControl,
  pragmaNoCache,
  routeMethods,
  storedHeadersOf,
  tagsResolver,
  type RequestCacheControl,
} from './_util.js'
import { Flight, type FlightOutcome, type FlightTable } from './flight.js'
import { acquireLock, lockKey, releaseLock, type HTTPCacheLease, type HTTPCacheLock } from './lock.js'
import type { CacheBypassReason, CacheMissReason, CacheObserver, CacheRoute, CacheSkipReason } from './observer.js'
import type { HTTPCacheEntry, HTTPCacheRead, HTTPCacheStore, HTTPCacheTagVersions } from './store.js'
import { withStoreSignal } from './store_signal.js'

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /** Read by the caching plugin: this route's cache settings, or `false` to turn caching off for it. */
    cache?: CacheControlOptions | false
  }
}

const DEFAULT_METHODS = ['GET', 'HEAD']
const DEFAULT_STATUS_CODES = [200]
const DEFAULT_MAX_ENTRY_SIZE = 24 * MiB

// Cache-status values reported via the status header (default `X-Cache`).
const CACHE_HIT = 'HIT'
const CACHE_MISS = 'MISS'
const CACHE_BYPASS = 'BYPASS'
const CACHE_STALE = 'STALE'

// RFC 5861 §4 — the responses a stale entry may stand in for.
const SIE_STATUS = new Set([500, 502, 503, 504])

// What describes a response's body, which a stale entry sent in its place must not carry over.
const REPRESENTATION_HEADERS: readonly string[] = [
  'content-type',
  'content-encoding',
  'content-language',
  'content-location',
  'content-disposition',
  'etag',
  'last-modified',
  'content-digest',
  'repr-digest',
  'content-md5',
]

// Names in a response's `Vary` that keep nothing out of the store: `Access-Control-*` is never stored, and the coding of
// an entry is checked against each request.
const UNCOUNTED_VARY: readonly string[] = ['origin', 'accept-encoding']

// RFC 9110 §5.5 — what a field value may hold; the server refuses to write anything else.
const FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/

// A `Cache-Control` that keeps a response from every shared cache, a CDN included.
const RESTRICTIVE = /(?:^|,)\s*(?:private|no-store)\b/i

export type ETagGenerator = (payload: Uint8Array) => string | Promise<string>

/**
 * Convenience DI key for an {@link ETagGenerator}, for an application that provides one and references it by
 * token: a `@Provides(ETagGenerator)` method of a `@Configuration` class, then
 * `.use(HTTPCaching(b => b.etagGenerator(ETagGenerator)))`. `HTTPCaching` never binds this key itself. A
 * per-route `@CacheControl({ etagGenerator })` still takes precedence over it.
 */
export const ETagGenerator = token<ETagGenerator>(Symbol.for('@caffeinejs/caching:etag_generator'))

/** The tags themselves, or a function that reads them off the request. */
export type CacheTags = string[] | ((req: IContext['req']) => readonly string[])

/**
 * The response header that names a response's tags to a CDN, such as Fastly's `Surrogate-Key` or Cloudflare's
 * `Cache-Tag`, and how its value is written from the tags one request named.
 */
export interface CacheTagHeader {
  name: string
  /**
   * The value. It answers for the CDN's separator and limits, and for encoding a tag read from the request. Unset, the
   * tags are joined with a space under `Surrogate-Key`, as Fastly reads them, and with a comma under any other name, as
   * Cloudflare, Akamai, Google Cloud CDN and CloudFront do.
   */
  format?: (tags: readonly string[]) => string
}

export interface CacheControlOptions {
  /**
   * How long a response stays fresh: the `max-age` sent to the client, and how long the server-side store serves
   * the entry as fresh; the store keeps it that long plus the longest of `staleWhileRevalidate` and
   * `staleIfError`. Without it nothing is stored. At least one second.
   */
  ttl?: Duration

  /** `s-maxage`, for shared caches downstream. The server-side store goes by `ttl`. */
  sharedMaxAge?: Duration
  /**
   * How long past `ttl` an entry may still be served while a fresh response is being produced. Sent as
   * `stale-while-revalidate`, and honoured by the server-side store too: the first request to find the entry
   * stale runs the handler, and the requests behind it are served the stale entry (`X-Cache: STALE`) until it
   * stores. Nothing without the route's lock, and never to a request whose `max-age` or `min-fresh` the entry
   * does not meet. Off under `mustRevalidate` or `proxyRevalidate`. Under `noCache` the store honours it, and the
   * header does not announce it.
   */
  staleWhileRevalidate?: Duration
  /**
   * How long past `ttl` an entry may stand in for a `500`, `502`, `503` or `504` the handler produces. Sent as
   * `stale-if-error`, and honoured by the server-side store too: the entry goes out in the error's place, with
   * its own status and headers, marked `X-Cache: STALE`. Off under `mustRevalidate` or `proxyRevalidate`. Under
   * `noCache` the store honours it, and the header does not announce it.
   */
  staleIfError?: Duration
  /**
   * Sends `no-store` on every response of the route, errors included, over a `Cache-Control` the handler wrote,
   * and stores nothing.
   */
  noStore?: boolean
  /**
   * Sends `no-cache`: a browser or a proxy asks again before each reuse. The server-side store does not go by it, and
   * still answers from its own entries, past `ttl` too where the route has a stale window.
   */
  noCache?: boolean
  mustRevalidate?: boolean
  proxyRevalidate?: boolean
  noTransform?: boolean
  /**
   * What `Cache-Control` tells the caches downstream. Left unset, a request that carries `Authorization`, or that an
   * authentication scheme identified some other way, is answered as `private`.
   *
   * Unless `storeIdentified` says otherwise, it also decides what the server-side store keeps: nothing under `private`,
   * the response to any client under `public`, and, left unset, the response to a client that is not identified. A
   * response that sets a cookie is stored only under `public`, without the cookie.
   */
  privacy?: 'private' | 'public'
  /**
   * Stores the response to an identified client, and serves it to every client the route lets through. Unset, it is
   * `true` for a `public` route and `false` for any other.
   *
   * Set it only where the whole response is the same for every client, its headers included, those a hook adds too:
   * anything that depends on who asks would reach someone else. The route's authentication and guards run before a
   * stored response is served; a check inside the handler does not.
   *
   * With `true` and no `privacy`, `Cache-Control` says `private` to every client, so no proxy keeps the response.
   * `false` does not change the header. A response that sets a cookie is still stored only on a `public` route.
   */
  storeIdentified?: boolean
  immutable?: boolean
  /**
   * The request headers the response depends on. Added to the response's `Vary`, and their values become part of
   * the default store key. `*` means the response is never stored.
   *
   * A response that names another header in its own `Vary`, written by the handler or a hook that runs before the
   * cache's, is not stored, and `observer.onSkip` is told `uncovered-vary`. `Origin` and `Accept-Encoding` do not
   * count. `*` always does.
   *
   * A route selected by a constraint — a version, a host — shares its URL with the routes selected otherwise, so
   * it must list the constraint's header here, or have its own `key`; it is refused at start-up otherwise.
   *
   * A response carrying a `Content-Encoding` other than `identity` is stored only when this lists `Accept-Encoding`,
   * or the route has its own `key`.
   */
  vary?: string[]
  /**
   * The query parameters the response depends on. The others are left out of the store key, so `?utm_source=`
   * does not fragment the cache. `[]` leaves the whole query out. Unset, the install's `varyByQuery` applies,
   * and without one the whole query counts.
   */
  varyByQuery?: string[]
  /**
   * The tags the entry is stored under: what `@CacheInvalidate({ tags })`, and `HTTPCacheStore.evictByTag` from
   * any service, reach it by. Non-empty strings; a list that holds anything else is refused at start-up.
   *
   * A function names them from the request, such as `` req => [`product:${req.param('id')}`] ``. It runs before the
   * request is validated, so a parameter is the text the client sent: give a value that has
   * several spellings one, so `042` and `42` are one tag, and do not throw on a malformed one, which validation
   * answers with a `400`. A function that throws, or returns anything but a list of non-empty strings, fails the
   * request. An empty list stores the response under no tag.
   *
   * A tag is kept in the store, some for good: name them from a bounded set, and never from personal data or a secret.
   * With the install's `tagHeader`, it also runs for a request the store takes no part in, unless the cache answers it as
   * private or the route is `noStore`, and the tags go out in that header.
   *
   * A response with tags whose versions the store did not answer before the handler ran is not stored: the read failed,
   * or the request carried `Range`, `If-Match` or `If-Unmodified-Since`.
   */
  tags?: CacheTags
  /** `false` sends no `ETag`. A handler's own `ETag` header is always kept, and used instead of a hash. */
  etag?: boolean
  /**
   * `false` lets every concurrent miss run the handler. On by default: the first miss for a key runs the handler
   * and the others wait, up to the install's `lockTimeout`, for what it stores. For a response that streams they wait
   * until its whole body was sent to the first client: turn it off where that client may read slowly, or the stream
   * does not end.
   */
  lock?: boolean
  /**
   * The request methods whose responses are cached, each with its own entries. Defaults to `GET` and `HEAD`.
   *
   * The default key is built from the method, the URL with its query and the `vary` headers, never the body: a `POST` listed

   * here is answered with whatever the first `POST` to that URL produced, unless `key` tells them apart.
   */
  methods?: string[]
  /**
   * The status codes whose responses are cached and replayed as they were. Defaults to `200`. A response with any
   * other status carries nothing of this policy but `noStore`.
   */
  statusCodes?: number[]
  /**
   * Derives the store key instead of the default. Eviction is by tag, so the key is the cache's own concern.
   *
   * It answers for every header the response varies on: a response carrying a `Content-Encoding` is stored whatever
   * the key reads, and served only to a request whose `Accept-Encoding` accepts that coding. A header the response names
   * in its own `Vary`, other than `Origin` and `Accept-Encoding`, must be in `vary` too, or the response is not stored.
   * Listing it there does not put it in the key: the function reads it.
   *
   * It also answers for the method. A key that does not read `req.method` gives a `GET` and a `HEAD` one entry, and a
   * route with its own `HEAD` handler then answers a `GET` with it.
   */
  key?: (req: IContext['req']) => string
  /**
   * Hashes the payload into the `ETag`, instead of the one given to `HTTPCaching`. The default tag is strong and
   * computed before any content-coding.
   */
  etagGenerator?: ETagGenerator
}

/** What the cache hooks need, resolved once at start-up by `HTTPCaching`. */
export interface CacheDeps {
  store: HTTPCacheStore
  etagGenerator: ETagGenerator | undefined
  statusHeader: string
  /**
   * Called as given. `HTTPCaching` hands over one wrapped so a throw never reaches the response; a caller building
   * these itself for `cachePlugin` or `attachCacheHooks` owns that.
   */
  observer?: CacheObserver
  /**
   * How long a store call may take before the cache goes on without it, reported like a rejection.
   * `HTTPCaching` sets two seconds unless told otherwise; left out here, a call is bounded by the request alone.
   */
  storeTimeout?: Duration
  /** The query parameters a store key carries, for a route that does not list its own. Unset: the whole query. */
  varyByQuery?: readonly string[]
  /**
   * The largest payload stored. A larger payload is not stored, and `observer.onSkip` is told. Defaults to 24 MiB. A
   * streamed response is held in memory up to this size while it is sent.
   */
  maxEntrySize?: ByteSize
  /** The install's flights, one table per install. Absent, with `lockTimeout`, concurrent misses each run the handler. */
  flights?: FlightTable
  /** How long a follower waits on a run, and, with `lock`, the longest a leader waits for it. */
  lockTimeout?: Duration
  /**
   * Mutual exclusion across the replicas sharing `store`, taken by the first miss on each. Used only with `flights`
   * and `lockTimeout`.
   */
  lock?: HTTPCacheLock
  /**
   * The response header that names each response's tags to a CDN. Unset, none is sent. Written on every response the
   * route gives to a method it caches, whatever its status, `304`s included, over one the handler wrote, unless the route
   * or a `Cache-Control` the handler or a hook wrote makes it private or no-store, the client is identified on a route
   * without `privacy`, or the request named no tag; a hit carries the one its entry holds. An answer a hook gives before
   * the cache runs carries none. A value that is not a valid field value, or a `format` that throws, leaves it out, told
   * to `observer.onError` as `tag-header`.
   */
  tagHeader?: CacheTagHeader
}

/** What the read hook leaves for the store hook of the same request. */
interface CacheRequestState {
  /** Served or `304`'d from the store, so the store hook skips. */
  cached: boolean
  /** The store key the read hook derived, which the store hook writes under. */
  key: string | null
  /** What the route's `tags` named for this request, asked once. */
  tags: readonly string[] | undefined
  /**
   * The version each tag had at the first read of the store that answered: before the handler ran, so an eviction
   * since then hides what it produced. `null` when none did.
   */
  versions: HTTPCacheTagVersions | null
  /**
   * The flight this request leads, so its store hook settles it — this one, never a newer flight under the same
   * key.
   */
  flight: Flight | null
  /** A stale entry the read hook found within `staleIfError`, for the store hook to replay over a 5xx. */
  stale: HTTPCacheEntry | null
  /** Puts back the validators a miss withheld from the handler, so the store hook answers them. */
  restore: (() => void) | null
  /** The lease this request holds while it runs the handler. */
  lease?: HTTPCacheLease
  /** Waited on another's handler run: a stream this request answers with is not copied. */
  followed: boolean
  /**
   * The response is copied as it is sent: the copy ends the flight and the lease, not the store hook nor the end of the
   * request.
   */
  copying: boolean
  /** The miss a leader owes while it waits for the lock: told once, by whichever comes first. */
  pendingMiss?: CacheMissReason
}

/**
 * Attaches the read and store hooks to one route, per its `@CacheControl` options.
 *
 * Serves cacheable responses from and stores them into the {@link HTTPCacheStore} in `deps`, and emits
 * `Cache-Control`/`ETag`/`Vary` headers.
 *
 * A handler that writes its own `Cache-Control` has decided for that response: the header is left as written
 * and the response is not stored. `noStore` and `@CacheControl(false)` are the exceptions, and overwrite it.
 *
 * Not stored either, and reported to `observer.onSkip`: a response larger than `maxEntrySize`, one that sets a cookie
 * unless the route is `public`, one whose own `Vary` names a header the route does not list, `Origin` and
 * `Accept-Encoding` aside, a stream cut before its end or whose length is not its `Content-Length`, a stream that
 * answers a `HEAD` or a request that waited on another's run, one with no body at all unless it answers a `HEAD`, and one
 * on a route with tags whose versions the store did not answer before the handler ran.
 *
 * A stream is copied as it is sent, and its body ends for the client once the entry is written. It gets no generated
 * `ETag`, and the `Last-Modified` the cache stamps goes to the entry alone.
 *
 * A store read is bounded by the request's own signal and by `storeTimeout`; a write is bounded by
 * `storeTimeout` alone, since the entry is for the requests that follow.
 *
 * Concurrent misses for one key run the handler once. The first leads and the rest wait on its flight; when
 * it stored, they are served the entry (`coalesced` on the hit event), otherwise they run the handler themselves
 * (`not-coalesced` on the miss event, or `unacceptable-coding` when it stored a coding the request does not
 * accept). The leader settles the flight from its store hook, or once the body it streams has ended, and a flight settles
 * itself at `lockTimeout` for a leader that has done neither. A follower whose own request ends first stops waiting.
 *
 * With `lock`, the first miss on each replica also takes the lock, under `http-cache:` and a hash of the store key,
 * then reads the store once more: it is served an entry another replica stored meanwhile, or runs the handler and
 * releases the lock once its write settled, or, for a stream, once its flight settled. The lock decides how long it
 * waits; the cache stops waiting at `lockTimeout`, and gives back a lease that comes later. A lock that rejects or does
 * not answer by then is reported to `observer.onError` as `lock`, and the request runs the handler without it. A
 * request `staleWhileRevalidate` lets be answered stale never takes the lock. A leader whose client leaves while it
 * waits stops waiting, and the handler the server still runs for it answers its followers; one whose handler timeout
 * answers it runs no handler. This relies on a store that returns the latest write it acknowledged.
 *
 * A conditional request is answered `304` in two shapes. From the store, the `304` carries only what guides a
 * cache update: `Cache-Control`, `Content-Location`, `ETag`, `Expires`, `Last-Modified`, `Vary`, and the `tagHeader`
 * when the entry holds one. When the
 * handler ran and its response matches, that response goes out as the `304`, with its own headers and without
 * its body or `Content-Length`; a streamed body is closed unread, and so is a streamed `5xx` a stale entry
 * replaces. On a `HEAD` the server drops the body after these hooks run, keeping its length.
 *
 * `@CacheControl(false)` gets the store hook alone — it has nothing to serve, but it still has to emit the
 * no-cache headers.
 *
 * @throws ErrConfiguration When a duration is not one, `ttl` is below one second, a listed tag is not a non-empty
 *   string, or the route is constrained and nothing in its key tells it from the other routes on
 *   its URL.
 */
export function attachCacheHooks(route: RouteDefinition, opts: CacheControlOptions | false, deps: CacheDeps): void {
  const { store, etagGenerator, statusHeader, observer, storeTimeout, flights, lockTimeout, lock } = deps
  const maxEntrySize = deps.maxEntrySize ?? DEFAULT_MAX_ENTRY_SIZE
  const tagHeader = deps.tagHeader
  const tagHeaderName = tagHeader?.name.toLowerCase()
  const tagSeparator = tagHeaderName === 'surrogate-key' ? ' ' : ','

  // Resolved here, once per route. Every call site below is `observer?.onX?.({...})`: the optional call
  // short-circuits before its argument is built, so an unobserved route allocates no event.
  const routeOf = cacheRouteResolver(route)

  if (opts === false) {
    // @CacheControl(false): actively disable caching with the full set of no-cache headers. The restrictive
    // form, so it is written over whatever the handler set.
    route.onSend(function cacheControl(ctx) {
      ctx.header('Cache-Control', 'no-store, max-age=0, must-revalidate, proxy-revalidate')
      ctx.header('Expires', '0')
      ctx.header('Pragma', 'no-cache')
      ctx.header('Surrogate-Control', 'no-store')
      ctx.header(statusHeader, CACHE_BYPASS)
      observer?.onBypass?.({ route: routeOf(ctx), reason: 'disabled' })
    })

    return
  }

  // Everything a request would otherwise work out again is worked out here, once per route.
  const read: CacheControlOptions = opts
  const methods = read.methods?.map(method => method.toUpperCase()) ?? DEFAULT_METHODS
  const statusCodes = read.statusCodes ?? DEFAULT_STATUS_CODES
  const ttlSeconds = read.ttl === undefined ? undefined : durationSeconds(route, 'ttl', read.ttl, 1)

  if (read.sharedMaxAge !== undefined) {
    durationSeconds(route, 'sharedMaxAge', read.sharedMaxAge, 0)
  }
  const swrDeclared =
    read.staleWhileRevalidate === undefined
      ? undefined
      : durationSeconds(route, 'staleWhileRevalidate', read.staleWhileRevalidate, 0)
  const sieDeclared =
    read.staleIfError === undefined ? undefined : durationSeconds(route, 'staleIfError', read.staleIfError, 0)

  // RFC 9111 §4.2.4 — a response that must be revalidated once stale is never served stale, whatever window it names.
  // `noCache` is for the caches downstream: this store goes by `ttl` and the windows.
  const staleAllowed = !read.mustRevalidate && !read.proxyRevalidate
  const swrSeconds = staleAllowed ? swrDeclared : undefined
  const sieSeconds = staleAllowed ? sieDeclared : undefined

  // What the store keeps the entry for: the freshness lifetime, and the longest stale window after it.
  const retentionSeconds =
    ttlSeconds === undefined ? undefined : ttlSeconds + Math.max(swrSeconds ?? 0, sieSeconds ?? 0)

  const tagsOf = tagsResolver(route, read.tags, { what: 'caching', required: false })
  assertConstraintsKeyed(route, read)

  const varyByQuery = read.varyByQuery ?? deps.varyByQuery
  const queryNames = varyByQuery === undefined ? undefined : new Set(varyByQuery)

  const storable = ttlSeconds !== undefined && !read.noStore

  // Whether one client's response is stored for all. A route that says `public` has said so already.
  const storeIdentified = read.storeIdentified ?? read.privacy === 'public'

  // A route that can never store never creates a flight: followers would wait for nothing.
  const lockable = read.lock !== false && flights !== undefined && lockTimeout !== undefined && storable

  // A hit replays the header that was stored, so a route whose entries identified clients share says `private` to all.
  const policyCacheControl = buildCacheControl(
    read,
    read.privacy === undefined && read.storeIdentified === true ? 'private' : undefined,
  )
  const privateCacheControl = buildCacheControl(read, 'private')
  // A response no CDN may keep has no use for the tag header, whoever the client is.
  const tagsPrivate =
    read.noStore === true || read.privacy === 'private' || (read.privacy === undefined && read.storeIdentified === true)
  const vary = read.vary?.length ? read.vary : undefined
  const varyAny = vary?.includes('*') === true
  // Whether the default key tells one content coding of a response from another.
  const keyedOnCoding = read.key === undefined && vary?.some(name => name.toLowerCase() === 'accept-encoding') === true
  const coveredVary = new Set([...UNCOUNTED_VARY, ...(vary ?? []).map(name => name.toLowerCase())])
  const statusHeaderName = statusHeader.toLowerCase()

  // One request's state, from its read hook to its store hook. Created on the first write: a request the read hook
  // leaves alone allocates nothing. Kept by `ctx.vars`: what answers a timeout is handed another object as its context.
  const states = new WeakMap<IContext['vars'], CacheRequestState>()

  function stateOf(ctx: IContext): CacheRequestState {
    let state = states.get(ctx.vars)
    if (state === undefined) {
      state = {
        cached: false,
        key: null,
        tags: undefined,
        versions: null,
        flight: null,
        stale: null,
        restore: null,
        followed: false,
        copying: false,
      }
      states.set(ctx.vars, state)
    }
    return state
  }

  // A key function reads the same request the handler will.
  const keyOf = (ctx: IContext): string => (read.key ? read.key(ctx.req) : defaultCacheKey(ctx.req, vary, queryNames))

  // One read of the store, which also keeps the versions of the request's tags for the store hook. The first read's
  // stay: a hook may have loaded the data before a later one. `undefined` once the request is over — the client left,
  // or the server has answered its handler timeout: nothing to serve, nothing to report.
  async function readStore(
    ctx: IContext,
    key: string,
  ): Promise<{ entry: HTTPCacheEntry | undefined; failed: boolean } | undefined> {
    const state = stateOf(ctx)
    const tags = (state.tags ??= tagsOf?.(ctx.req))
    let found: HTTPCacheRead | undefined

    try {
      found = await withStoreSignal('get', ctx.signal, storeTimeout, signal => store.get(key, { tags, signal }))
    } catch (error) {
      // A store that is down costs the cache, not the request.
      if (!ctx.signal.aborted) {
        observer?.onError?.({ route: routeOf(ctx), operation: 'get', error })
      }
    }

    // A store that does not honour the signal may answer after the request ended — its client left, or its handler
    // timeout answered it — and a run started for it then may have no store hook to settle it.
    if (ctx.signal.aborted) {
      return undefined
    }

    if (found !== undefined && tags !== undefined) {
      state.versions ??= found.versions
    }

    return { entry: found?.entry, failed: found === undefined }
  }

  // Why the store takes no part in this request, if it does not: its response belongs to one client. Unless the route
  // says otherwise, any proof of who the client is makes it so: the `Authorization` header (RFC 9111 §3.5), or a
  // principal an authentication scheme established some other way, a session cookie for one.
  function withheldOf(ctx: IContext): 'private' | 'authorization' | 'authenticated' | undefined {
    if (storeIdentified) {
      return undefined
    }

    if (read.privacy === 'private') {
      return 'private'
    }

    if (ctx.req.header('authorization')) {
      return 'authorization'
    }

    // `null` until a scheme authenticates.
    const user = ctx.user as Principal | null

    return user?.authenticated === true ? 'authenticated' : undefined
  }

  // RFC 9111 §4.1 — whether the response names in `Vary` a request header the route does not: stored, it would answer a
  // request it was not made for. `*` is never covered.
  function variesUncovered(ctx: IContext): boolean {
    const names =
      ctx
        .getHeader('vary')
        ?.split(',')
        .map(name => name.trim().toLowerCase()) ?? []
    return names.some(name => name !== '' && !coveredVary.has(name))
  }

  // Names the request's tags to a CDN. The header is the cache's: one the handler wrote goes. A value the server would
  // refuse is left out and reported: the response goes out without it, and is stored without it.
  function writeTagHeader(ctx: IContext, state: CacheRequestState | undefined): void {
    ctx.removeHeader(tagHeaderName!)

    const tags = state?.tags
    if (tags === undefined || tags.length === 0 || tagsPrivate) {
      return
    }

    const own = ctx.getHeader('cache-control')
    if (own !== undefined && RESTRICTIVE.test(own)) {
      return
    }

    let value: string
    try {
      value = tagHeader!.format === undefined ? tags.join(tagSeparator) : tagHeader!.format(tags)
    } catch (error) {
      observer?.onError?.({ route: routeOf(ctx), operation: 'tag-header', error })
      return
    }

    if (typeof value !== 'string' || !FIELD_VALUE.test(value)) {
      // The value is left out of the message: it can come from the request.
      const error = new ErrConfiguration(
        errMessage(
          `Cannot send the "${tagHeader!.name}" header on "${routeMethods(route)} ${route.url}": its value is not a valid header field value`,
        )
          .solutions(
            "Encode a tag read from the request, in the route's tags function or in format, such as with encodeURIComponent",
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
      observer?.onError?.({ route: routeOf(ctx), operation: 'tag-header', error })
      return
    }

    ctx.header(tagHeaderName!, value)
  }

  // A stored entry's tag header goes out as the entry holds it, or not at all, and never on a response another hook
  // made private or no-store.
  function replayTagHeader(ctx: IContext, apply: () => void): void {
    if (tagHeaderName === undefined) {
      apply()
      return
    }

    ctx.removeHeader(tagHeaderName)
    apply()
    const own = ctx.getHeader('cache-control')
    if (own !== undefined && RESTRICTIVE.test(own)) {
      ctx.removeHeader(tagHeaderName)
    }
  }

  // Checks if the request is cacheable and returns the cached response if it is. After the guards, which run at the start
  // of this point: a hit never reaches a caller one of them refuses.
  const onBeforeValidation = async function cacheControl(ctx: IContext): Promise<void> {
    if (!methods.includes(ctx.req.method)) {
      // No status header here, but the observer still hears of it: leaving it out would drop these requests from
      // every hit ratio computed off the events.
      observer?.onBypass?.({ route: routeOf(ctx), reason: 'method' })
      return
    }

    const withheld = withheldOf(ctx)

    // The tag header names the tags of every response the route caches, those the store takes no part in too: they are
    // read here, before validation, as the store read reads them. Not for a response the cache answers as private.
    if (
      tagHeader !== undefined &&
      tagsOf !== undefined &&
      !tagsPrivate &&
      (read.privacy !== undefined || withheld === undefined)
    ) {
      const state = stateOf(ctx)
      state.tags ??= tagsOf(ctx.req)
    }

    if (withheld !== undefined) {
      ctx.header(statusHeader, CACHE_BYPASS)
      observer?.onBypass?.({ route: routeOf(ctx), reason: withheld })
      return
    }

    // RFC 9111 §4.1 — Vary: * always fails to match; never serve from cache
    if (varyAny) {
      ctx.header(statusHeader, CACHE_BYPASS)
      observer?.onBypass?.({ route: routeOf(ctx), reason: 'vary-any' })
      return
    }

    // RFC 9111 §5.2.1 — a client asking for a fresh response is not answered from the store
    const directives = parseRequestCacheControl(ctx.req.header('cache-control'))
    const bypass: CacheBypassReason | undefined = directives.noCache
      ? 'no-cache'
      : directives.noStore
        ? 'no-store'
        : directives.maxAge === 0
          ? 'max-age-0'
          : pragmaNoCache(ctx.req)
            ? 'pragma-no-cache'
            : undefined
    if (bypass !== undefined) {
      ctx.header(statusHeader, CACHE_BYPASS)
      observer?.onBypass?.({ route: routeOf(ctx), reason: bypass })

      // The handler's response refreshes the store, so the versions of its tags are read before it runs. The entry is
      // left alone.
      if (tagsOf !== undefined && storable && !directives.noStore && !partial(ctx)) {
        const key = keyOf(ctx)
        stateOf(ctx).key = key
        await readStore(ctx, key)
      }
      return
    }

    // RFC 9111 §4.3.2 — If-Match and If-Unmodified-Since are not a cache's to evaluate: answered from the store, a
    // precondition that no longer holds would get the stored 200 instead of the handler's 412. A request for the store
    // alone (§5.2.1.7) never reaches the handler that evaluates them, and no stored answer is consistent with them
    if (ctx.req.header('if-match') !== undefined || ctx.req.header('if-unmodified-since') !== undefined) {
      if (directives.onlyIfCached) {
        observer?.onMiss?.({ route: routeOf(ctx), key: keyOf(ctx), reason: 'only-if-cached' })
        ctx.status(504).body()
        return
      }

      ctx.header(statusHeader, CACHE_BYPASS)
      observer?.onBypass?.({ route: routeOf(ctx), reason: 'precondition' })
      return
    }

    // RFC 9110 §14.2 — a stored whole response does not answer a request for part of one; the handler does. A
    // request for the store alone is answered from it whole, which a server may send in place of a part.
    if (ctx.req.header('range') !== undefined && !directives.onlyIfCached) {
      ctx.header(statusHeader, CACHE_BYPASS)
      observer?.onBypass?.({ route: routeOf(ctx), reason: 'range' })
      return
    }

    // Derived once and carried to the store hook, so the two cannot disagree on it.
    const key = keyOf(ctx)
    stateOf(ctx).key = key

    const found = await readStore(ctx, key)
    if (found === undefined) {
      return
    }

    const { entry: cached, failed: readFailed } = found
    if (cached !== undefined) {
      if (!codingAccepted(ctx, cached)) {
        return miss(ctx, key, directives, 'unacceptable-coding', !readFailed, true)
      }

      const age = ageOf(cached)
      if (accepts(age, directives)) {
        return serve(ctx, cached, age, false, false)
      }

      if (!expired(age)) {
        return miss(ctx, key, directives, 'stale-for-request', !readFailed, true)
      }

      // Past its ttl, yet not past what the route allows. A request that may be answered stale never takes the lock.
      let contend = true
      if (requestAccepts(age, directives)) {
        // RFC 9111 §5.2.1.2 — a client that accepts a stale entry takes the one the route keeps, at once, and
        // waits on nobody; an `only-if-cached` request too. Never where the route requires revalidation.
        if (
          staleAllowed &&
          directives.maxStale !== undefined &&
          age - ttlSeconds! <= directives.maxStale &&
          age < retentionSeconds!
        ) {
          return serve(ctx, cached, age, false, true)
        }

        // Kept for the store hook to replay over a 5xx, and served as it is to whoever arrives while the handler
        // is already running for this key.
        if (!directives.onlyIfCached) {
          if (sieSeconds !== undefined && age < ttlSeconds! + sieSeconds) {
            stateOf(ctx).stale = cached
          }
          if (swrSeconds !== undefined && age < ttlSeconds! + swrSeconds && lockable && !readFailed) {
            contend = false
            const flight = flights!.get(key)
            if (flight !== undefined) {
              return serve(ctx, cached, age, false, true)
            }
          }
        }
      }

      return miss(ctx, key, directives, 'expired', !readFailed, contend)
    }

    return miss(ctx, key, directives, 'absent', !readFailed, true)
  }

  // RFC 9111 §4.2.3 — apparent age of the stored response, in whole seconds.
  function ageOf(entry: HTTPCacheEntry): number {
    return entry.storedAt ? Math.max(0, Math.floor((Date.now() - entry.storedAt) / 1000)) : 0
  }

  // A store is trusted to expire its entries, not relied on to: one that hands back an entry past the route's
  // ttl has nothing fresh to offer.
  function expired(age: number): boolean {
    return ttlSeconds !== undefined && age >= ttlSeconds
  }

  // RFC 9111 §5.2.1.1 and §5.2.1.3 — a client's max-age caps the age it accepts, and its min-fresh the freshness
  // it wants left. Neither is a reason to serve stale.
  function requestAccepts(age: number, directives: RequestCacheControl): boolean {
    return (
      (directives.maxAge === undefined || age <= directives.maxAge) &&
      (directives.minFresh === undefined || ttlSeconds === undefined || age + directives.minFresh <= ttlSeconds)
    )
  }

  function accepts(age: number, directives: RequestCacheControl): boolean {
    return !expired(age) && requestAccepts(age, directives)
  }

  // Nothing to serve. A miss either joins the flight already running the handler for this key, or starts one and
  // runs the handler itself. A miss the store could not even be asked about does neither: there would be nothing
  // for a follower to read.
  async function miss(
    ctx: IContext,
    key: string,
    directives: RequestCacheControl,
    reason: CacheMissReason,
    canJoin: boolean,
    contend: boolean,
  ): Promise<void> {
    if (directives.onlyIfCached) {
      observer?.onMiss?.({ route: routeOf(ctx), key, reason: 'only-if-cached' })
      ctx.status(504).body()
      return
    }

    if (lockable && canJoin) {
      const flight = flights!.get(key)
      if (flight !== undefined) {
        return follow(ctx, key, directives, flight)
      }

      const state = stateOf(ctx)
      state.flight = new Flight(flights!, key, lockTimeout!)
      if (lock !== undefined && contend) {
        // Owed until the wait ends: a stale entry that replaces a handler timeout's answer may come first.
        state.pendingMiss = reason
        if (await takeLock(ctx, key, directives)) {
          reportMiss(ctx, state)
          return
        }
        state.pendingMiss = undefined
      }
    }

    // RFC 9111 §4.3.1 — a miss that may be stored asks the handler for the whole response, not a 304 of its own,
    // which would leave nothing to store: the store hook answers the client's validators from that response.
    if (
      ttlSeconds !== undefined &&
      !read.noStore &&
      (ctx.req.hasHeader('if-none-match') || ctx.req.hasHeader('if-modified-since'))
    ) {
      stateOf(ctx).restore = withholdValidators(ctx)
    }

    ctx.header(statusHeader, CACHE_MISS)
    observer?.onMiss?.({ route: routeOf(ctx), key, reason })
  }

  // Across replicas: waits for the lock, then reads the store once, for the entry the replica before stored. `true`
  // once this request is served or over; `false` when it runs the handler, holding the lock when it got it.
  async function takeLock(ctx: IContext, key: string, directives: RequestCacheControl): Promise<boolean> {
    const state = stateOf(ctx)
    let lease: HTTPCacheLease
    try {
      lease = await acquireLock(lock!, lockKey(key), ctx.signal, lockTimeout!, releaseFailed(routeOf(ctx)))
    } catch (error) {
      // Over: its client left, and the server still runs its handler; or its handler timeout answered, and the handler
      // does not run. Either way the flight settles from the store hook or its own timer. Nothing to report.
      if (ctx.signal.aborted) {
        return true
      }
      observer?.onError?.({ route: routeOf(ctx), operation: 'lock', error })
      return false
    }

    state.lease = lease
    // Over, now or during the read: a handler timeout's answer may have given the lease back already.
    if (ctx.signal.aborted) {
      giveBack(ctx, state)
      return true
    }

    const found = await readStore(ctx, key)
    if (found === undefined) {
      giveBack(ctx, state)
      return true
    }

    const entry = found.entry
    if (entry !== undefined && codingAccepted(ctx, entry) && accepts(ageOf(entry), directives)) {
      state.pendingMiss = undefined
      serve(ctx, entry, ageOf(entry), true, false)
      finish(ctx, state, 'stored')
      return true
    }

    return false
  }

  // Tells the miss a leader that waited for the lock still owes, once.
  function reportMiss(ctx: IContext, state: CacheRequestState): void {
    const reason = state.pendingMiss
    if (reason !== undefined) {
      state.pendingMiss = undefined
      observer?.onMiss?.({ route: routeOf(ctx), key: state.key!, reason })
    }
  }

  // How a leader's run ended: settles its flight and gives its lease back, each once. The release is not awaited.
  function finish(ctx: IContext, state: CacheRequestState | undefined, outcome: FlightOutcome): void {
    state?.flight?.settle(outcome)
    giveBack(ctx, state)
  }

  // Releases the lease the request holds, once, whoever comes first. Not awaited.
  function giveBack(ctx: IContext, state: CacheRequestState | undefined): void {
    const lease = state?.lease
    if (lease !== undefined) {
      state!.lease = undefined
      releaseLock(lease).catch(releaseFailed(routeOf(ctx)))
    }
  }

  // A release that failed: told when it settles, which may be after the response. It is given the route, never the
  // request: a lock call that stays pending would keep the request alive with it.
  function releaseFailed(route: CacheRoute): (error: unknown) => void {
    return error => observer?.onError?.({ route, operation: 'lock', error })
  }

  async function follow(ctx: IContext, key: string, directives: RequestCacheControl, flight: Flight): Promise<void> {
    stateOf(ctx).followed = true
    const outcome = await flight.wait(ctx.signal)
    let reason: CacheMissReason = 'not-coalesced'

    // The request is over — the client left, or the server has answered its handler timeout: nothing to serve,
    // nobody to tell.
    if (outcome === undefined) {
      return
    }

    if (outcome !== 'not-stored') {
      const reread = await readStore(ctx, key)
      if (reread === undefined) {
        return
      }

      const again = reread.entry
      if (again !== undefined && !codingAccepted(ctx, again)) {
        reason = 'unacceptable-coding'
      } else if (again !== undefined) {
        const age = ageOf(again)
        if (accepts(age, directives)) {
          return serve(ctx, again, age, true, false)
        }

        // The leader was answered with the stale entry in place of its 5xx: so is a follower it still covers.
        if (
          outcome === 'rescued' &&
          sieSeconds !== undefined &&
          expired(age) &&
          age < ttlSeconds! + sieSeconds &&
          requestAccepts(age, directives)
        ) {
          return serve(ctx, again, age, true, true)
        }
      }
    }

    // What the leader did is no use to this request: it runs the handler itself, and leads nobody.
    ctx.header(statusHeader, CACHE_MISS)
    observer?.onMiss?.({ route: routeOf(ctx), key, reason })
  }

  function serve(ctx: IContext, cached: HTTPCacheEntry, age: number, coalesced: boolean, stale: boolean): void {
    const state = stateOf(ctx)
    state.cached = true
    const status = stale ? CACHE_STALE : CACHE_HIT

    // RFC 9110 §13.2.1 — preconditions apply to GET and HEAD, and only where the answer would be a 2xx.
    if (
      (ctx.req.method === 'GET' || ctx.req.method === 'HEAD') &&
      cached.statusCode >= 200 &&
      cached.statusCode < 300 &&
      isNotModified(ctx.req, cached.etag, cached.lastModified)
    ) {
      observer?.onHit?.({
        route: routeOf(ctx),
        key: state.key!,
        revalidated: true,
        age: age * Second,
        coalesced,
        stale,
      })
      replayTagHeader(ctx, () => applyStoredHeaders(ctx, cached.headers, 'revalidation', tagHeaderName))
      ctx.status(304).header(statusHeader, status).header('Age', String(age)).body()
      return
    }

    observer?.onHit?.({
      route: routeOf(ctx),
      key: state.key!,
      revalidated: false,
      age: age * Second,
      coalesced,
      stale,
    })
    replayTagHeader(ctx, () => applyStoredHeaders(ctx, cached.headers, 'hit'))

    // The payload goes out on a HEAD too: the server drops the body and keeps its length, which is the
    // Content-Length a GET would have carried (RFC 9110 §8.6). A HEAD's own empty body goes out as none, so that
    // it claims no length of zero: it carries the one its handler declared, if any.
    ctx
      .status(cached.statusCode)
      .header(statusHeader, status)
      .header('Age', String(age))
      .body(emptyHead(ctx, cached.payload) ? undefined : cached.payload)
  }

  // The store hook: emits the cache headers and stores the response. A leader settles its flight here, whatever
  // happened — `stored` once the write landed, `not-stored` on every other way out, the throw included.
  //
  // A response the policy caches awaits the store; every other one is finished here and now, so a response the
  // server sends while this route's read hook is still waiting on the store — its handler timeout's 503 — goes
  // out without waiting on it.
  const onSend = function cacheControl(
    ctx: IContext,
    payload: SendPayload,
  ): SendPayload | void | Promise<SendPayload | void> {
    const state = states.get(ctx.vars)
    if (state?.cached) {
      return
    }

    state?.restore?.()

    // RFC 5861 §4 — the stale entry the read hook kept stands in for the handler's 5xx.
    const stale = state?.stale ?? null
    if (stale !== null && SIE_STATUS.has(ctx.statusCode)) {
      discard(payload)
      return replace(ctx, state!, stale)
    }

    // On every response of the route, whatever its status (RFC 9110 §12.5.5), and added to what other plugins
    // already said the response varies on.
    if (vary !== undefined) {
      appendVary(ctx, vary)
    }

    // Before the response is stored, so that the entry replays it.
    if (tagHeader !== undefined && methods.includes(ctx.req.method)) {
      writeTagHeader(ctx, state)
    }

    // A handler that wrote its own Cache-Control has decided for this response: it is left as written, and the
    // response is not stored under a policy it opted out of. `noStore` is the exception: the restrictive form is
    // written over whatever the handler said.
    const handlerDecides = ctx.hasHeader('cache-control')

    // The policy describes the responses the route caches. Anything else — an error, a method the route does not
    // cache, a part of a body, whatever `statusCodes` lists — gets nothing permissive from it, only the one directive
    // that restricts. A part answers one request only, and stored under the whole's key it would answer the next.
    const part = ctx.statusCode === 206 || ctx.hasHeader('content-range')
    if (!methods.includes(ctx.req.method) || !statusCodes.includes(ctx.statusCode) || part) {
      if (read.noStore) {
        ctx.header('Cache-Control', 'no-store')
      }

      finish(ctx, state, 'not-stored')
      return
    }

    return send(ctx, state, payload, handlerDecides).finally(() => {
      if (state?.copying !== true) {
        finish(ctx, state, 'not-stored')
      }
    })
  }

  // The entry goes out as it was stored: its status, its headers over the error's, its payload. `Retry-After`
  // belonged to the error, and so did what described its body. On a HEAD the server drops the payload after this hook
  // and keeps its length. Nothing is stored, and the leader's followers are told a stale entry was served in its place.
  function replace(ctx: IContext, state: CacheRequestState, stale: HTTPCacheEntry): SendPayload {
    const replaced = ctx.statusCode
    const age = ageOf(stale)

    ctx.status(stale.statusCode)
    ctx.removeHeader('retry-after')
    for (const name of REPRESENTATION_HEADERS) {
      ctx.removeHeader(name)
    }
    replayTagHeader(ctx, () => applyStoredHeaders(ctx, stale.headers, 'replacement'))
    ctx.header(statusHeader, CACHE_STALE).header('Age', String(age))
    finish(ctx, state, 'rescued')
    reportMiss(ctx, state)
    observer?.onStaleIfError?.({ route: routeOf(ctx), key: state.key!, age: age * Second, replaced })

    if (
      (ctx.req.method === 'GET' || ctx.req.method === 'HEAD') &&
      stale.statusCode >= 200 &&
      stale.statusCode < 300 &&
      isNotModified(ctx.req, stale.etag, stale.lastModified)
    ) {
      ctx.status(304)
      return null
    }

    return emptyHead(ctx, stale.payload) ? null : stale.payload
  }

  async function send(
    ctx: IContext,
    state: CacheRequestState | undefined,
    payload: SendPayload,
    handlerDecides: boolean,
  ): Promise<SendPayload | void> {
    const withheld = withheldOf(ctx) !== undefined

    if (!handlerDecides || read.noStore) {
      const cacheControl = read.privacy === undefined && withheld ? privateCacheControl : policyCacheControl
      if (cacheControl) {
        ctx.header('Cache-Control', cacheControl)
      }
    }

    const head = ctx.req.method === 'HEAD'

    // A HEAD handler that returned nothing has an empty body to store.
    const body = head && payload === null ? '' : payload
    const isBody = typeof body === 'string' || body instanceof Uint8Array

    // The handler's validators are the better ones — it knows the resource's version and when it changed.
    let etag = ctx.getHeader('etag')
    if (etag === undefined && read.etag !== false && !read.noStore && isBody && !emptyHead(ctx, body)) {
      etag = await generateETag(body, read.etagGenerator ?? etagGenerator)
      ctx.header('ETag', etag)
    }

    const handlerLastModified = ctx.getHeader('last-modified')

    // The response just produced is the current representation, so a client that already holds it is told so.
    // The cache's own Last-Modified is left out: stamped this second, it would match a copy from earlier in the
    // same second whatever had changed since.
    const notModified =
      (ctx.req.method === 'GET' || ctx.req.method === 'HEAD') &&
      ctx.statusCode >= 200 &&
      ctx.statusCode < 300 &&
      isNotModified(ctx.req, etag, handlerLastModified)

    // ETag and storage are independent — etag: false must not prevent caching
    // A response that belongs to one client is not stored, unless the route says it is every client's
    // RFC 9111 §4.1 — Vary: * means the response must never be cached
    // RFC 9111 §5.2.1.5 — nor is the response to a request that said no-store
    const wanted =
      ttlSeconds !== undefined &&
      !read.noStore &&
      !withheld &&
      !varyAny &&
      !handlerDecides &&
      !parseRequestCacheControl(ctx.req.header('cache-control')).noStore

    // A handler that returned nothing: the server sends an empty body, and there is nothing to hash or replay.
    // Reported, since the route asked for the response to be stored and it will be a miss again next time.
    if (wanted && body === null) {
      observer?.onSkip?.({ route: routeOf(ctx), key: state?.key ?? keyOf(ctx), reason: 'empty', size: 0 })
    }

    // A handler's stream, or one an earlier `onSend` hook made: copied as it is sent, and stored once it ends.
    const streamed = payload instanceof ReadableStream
    let answered: SendPayload = payload

    if (wanted && (isBody || streamed)) {
      // The read hook derived it unless it returned before getting that far.
      const key = state?.key ?? keyOf(ctx)
      const versions = state?.versions ?? undefined
      const size = typeof body === 'string' ? Buffer.byteLength(body) : isBody ? body.byteLength : undefined
      const declared = streamed ? ctx.getHeader('content-length') : undefined
      const skip = (reason: CacheSkipReason): void => {
        observer?.onSkip?.({ route: routeOf(ctx), key, reason, ...(size !== undefined && { size }) })
      }

      if (read.privacy !== 'public' && ctx.hasHeader('set-cookie')) {
        // A response that sets a cookie is taken for one client's, unless the route said `public`.
        skip('set-cookie')
      } else if (read.key === undefined && !keyedOnCoding && coded(ctx.getHeader('content-encoding'))) {
        // RFC 9111 §4.1: coded bytes, such as a compressor wrote, answer only the requests that accept that coding,
        // which a key without Accept-Encoding cannot tell apart.
        skip('uncovered-vary')
      } else if (variesUncovered(ctx)) {
        skip('uncovered-vary')
      } else if ((size ?? Number(declared ?? 0)) > maxEntrySize) {
        skip('entry-too-large')
      } else if (
        tagsOf !== undefined &&
        versions === undefined &&
        ((state?.key ?? null) === null || state!.tags?.length !== 0)
      ) {
        // An eviction while the handler ran could not be told from one before it. A request the store was not read for
        // is not stored, whatever tags the tag header read for it.
        skip('unknown-tag-versions')
      } else if (streamed && (head || notModified || state?.followed === true)) {
        // The server never reads a HEAD's stream, nor this hook one it answers with a 304. The requests a run let go
        // all run the handler at once: a copy each would hold as many bodies in memory.
        skip('stream')
      } else {
        const lastModified = handlerLastModified ?? new Date().toUTCString()
        if (handlerLastModified === undefined && !streamed) {
          ctx.header('Last-Modified', lastModified)
        }

        // Taken now: the head of a stream has gone by the time its body ends.
        const headers = storedHeadersOf(ctx, statusHeaderName)
        if (streamed && handlerLastModified === undefined) {
          headers['last-modified'] = lastModified
        }
        const contentLength = ctx.getHeader('content-length')
        if (head && contentLength !== undefined) {
          headers['content-length'] = contentLength
        }
        const { statusCode } = ctx
        const storedAt = Date.now()

        // Bounded by `storeTimeout` alone: the entry is for the requests that follow, whatever became of this one.
        const write = async (stored: string | Uint8Array, bytes: ByteSize): Promise<void> => {
          try {
            await withStoreSignal('put', undefined, storeTimeout, signal =>
              store.put(
                key,
                { payload: stored, statusCode, etag, lastModified, storedAt, headers },
                { ttl: retentionSeconds! * Second, tags: versions, signal },
              ),
            )

            finish(ctx, state, 'stored')
            observer?.onStore?.({ route: routeOf(ctx), key, size: bytes, ttl: read.ttl!, tags: state?.tags })
          } catch (error) {
            // Nothing was stored; the response the handler produced still goes out.
            observer?.onError?.({ route: routeOf(ctx), operation: 'put', error })
          }
        }

        if (isBody) {
          await write(body, size!)
        } else {
          // Neither text nor bytes, so the stream this block was entered for.
          answered = copied(ctx, state, payload as ReadableStream<Uint8Array>, declared, write, skip)
        }
      }
    }

    if (notModified) {
      ctx.status(304)
      discard(payload)

      return null
    }

    return answered
  }

  // The stream a leader answers with, copied as it is sent: its requests wait until the copy is written or lost.
  function copied(
    ctx: IContext,
    state: CacheRequestState | undefined,
    payload: ReadableStream<Uint8Array>,
    declared: string | undefined,
    write: (stored: Uint8Array, bytes: ByteSize) => Promise<void>,
    skip: (reason: CacheSkipReason) => void,
  ): ReadableStream<Uint8Array> {
    const lost = (reason: 'entry-too-large' | 'stream'): void => {
      finish(ctx, state, 'not-stored')
      skip(reason)
    }

    if (state !== undefined) {
      state.copying = true
      // At `lockTimeout` too: a client that reads slowly must not keep the key from the other replicas.
      void state.flight?.done.then(() => giveBack(ctx, state))
    }

    const copy = copyStream(payload, maxEntrySize, {
      async whole(stored) {
        if (declared !== undefined && Number(declared) !== stored.byteLength) {
          lost('stream')
          return
        }

        try {
          await write(stored, stored.byteLength)
        } finally {
          finish(ctx, state, 'not-stored')
        }
      },
      lost,
    })

    if (declared !== undefined) {
      // The copy has the bytes of its source: written again, their length stands.
      ctx.header('content-length', declared)
    }

    return copy
  }

  route.onBeforeValidation(onBeforeValidation)
  route.onSend(onSend)

  // A lease the store hook did not give back: a send hook before it failed twice, or a forced close cut the request.
  // The request ends once its answer went through the store hook, so this never comes ahead of it. The write of a
  // copied stream may outlast a request whose client left: its lease goes back with the flight.
  if (lock !== undefined && lockable) {
    route.onRequestEnd(function cacheControl(ctx) {
      const state = states.get(ctx.vars)
      if (state?.copying !== true) {
        giveBack(ctx, state)
      }
    })
  }
}

// Whether the request asks for a part, or carries a precondition only the handler evaluates.
function partial(ctx: IContext): boolean {
  return ctx.req.hasHeader('range') || ctx.req.hasHeader('if-match') || ctx.req.hasHeader('if-unmodified-since')
}

// Whether the payload is the empty body of a HEAD, which says nothing of the representation: not its hash, nor its length.
function emptyHead(ctx: IContext, payload: string | Uint8Array): boolean {
  return ctx.req.method === 'HEAD' && payload.length === 0
}

// The server closes only the stream it sends. A stream the cache answers in place of would keep the file, socket
// or upstream connection behind it open until it is collected. A source that fails to cancel is no reason to fail
// the response.
function discard(payload: SendPayload): void {
  if (payload instanceof ReadableStream) {
    payload.cancel().catch(() => undefined)
  }
}

// The codings a `Content-Encoding` names, identity left out.
function codingsOf(contentEncoding: string | readonly string[] | undefined): string[] {
  if (contentEncoding === undefined) {
    return []
  }

  return (typeof contentEncoding === 'string' ? contentEncoding : contentEncoding.join(','))
    .split(',')
    .map(coding => coding.trim())
    .filter(coding => coding !== '' && coding.toLowerCase() !== 'identity')
}

function coded(contentEncoding: string | undefined): boolean {
  return codingsOf(contentEncoding).length > 0
}

// Whether the request accepts every coding the entry was stored in.
function codingAccepted(ctx: IContext, entry: HTTPCacheEntry): boolean {
  const name = Object.keys(entry.headers).find(header => header.toLowerCase() === 'content-encoding')
  const acceptEncoding = ctx.req.header('accept-encoding')
  return codingsOf(name === undefined ? undefined : entry.headers[name]).every(coding =>
    acceptsEncoding(acceptEncoding, coding),
  )
}
