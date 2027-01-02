# @caffeinejs/caching

HTTP response caching for a Caffeine web application: a server-side store in front of your handlers, and the
`Cache-Control`, `ETag`, `Last-Modified`, `Vary` and `Age` headers that let browsers and proxies cache too.
Follows RFC 9110, RFC 9111 and RFC 5861.

```sh
npm install -E @caffeinejs/caching
```

| Import                               | What it holds                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `@caffeinejs/caching/http`           | `HTTPCaching`, `@CacheControl`, `@CacheInvalidate`, `HTTPCacheStore`, observers                               |
| `@caffeinejs/caching/store/memory`   | `MemoryHTTPCacheStore`, an in-process LRU store                                                               |
| `@caffeinejs/caching/store/redis`    | `RedisHTTPCacheStore`, for Redis or Valkey, one server or a cluster                                           |
| `@caffeinejs/caching/store/redisbun` | `BunRedisHTTPCacheStore`, for Redis or Valkey on Bun's own client, one server                                 |
| `@caffeinejs/caching/store/keyv`     | `KeyvHTTPCacheStore`, on a `Keyv` or a cache-manager cache                                                    |
| `@caffeinejs/caching`                | The general-purpose `Cache` contract: `Cache`, `CacheEntry`, `CachePutItem`. Not what the HTTP cache runs on. |

## Quick start

Two halves: install the plugin once, then say which routes cache. A decorated route with no plugin installed
over it starts, and is served uncached. There is no default store: you pass one.

```ts
import { CacheControl, CacheInvalidate, HTTPCaching } from '@caffeinejs/caching/http'
import { MemoryHTTPCacheStore } from '@caffeinejs/caching/store/memory'
import { Controller, Get, Put, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Minute } from '@caffeinejs/std/duration'

@Controller('/pets')
class PetsController {
  @CacheControl({ ttl: 5 * Minute, tags: ['pets'] })
  @Get('/')
  list() {
    return petStore.all()
  }

  // Evicts every entry stored under `pets`, once this answers with a 2xx or a 3xx.
  @CacheInvalidate({ tags: ['pets'] })
  @Put('/:id')
  update() {
    // ...
  }
}

const app = createWebApplication({ adapter: node() }).use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
await app.run()
```

The first `GET /pets` runs the handler and answers `X-Cache: MISS`. For the next five minutes the same request is
answered from the store with `X-Cache: HIT` and an `Age` header, and the handler does not run. Concurrent
requests for a response that is not stored yet run the handler once, not once each.

`@CacheControl` on a class applies to every route of the controller. The same options are available without
decorators, as route options set with `.config(...)`:

```ts
import '@caffeinejs/caching/http' // declares the `cache` and `cacheInvalidate` route options
import { Router } from '@caffeinejs/http'
import { Minute } from '@caffeinejs/std/duration'

const pets = new Router('/pets')
pets
  .get('/')
  .config({ cache: { ttl: 5 * Minute, tags: ['pets'] } })
  .handler(() => petStore.all())
pets
  .post('/')
  .config({ cacheInvalidate: { tags: ['pets'] } })
  .handler(() => ({ created: true }))
```

A duration is a `Duration` from `@caffeinejs/std/duration`, a number of milliseconds written with its constants:
`30 * Second`, `5 * Minute`, `1 * Day`. A `ttl` is at least one second: `max-age` is whole seconds.

## What is cached

A response is stored when all of these hold:

- the route has a `ttl`, and does not say `noStore`
- the request method is in `methods` (default `GET` and `HEAD`) and the status is in `statusCodes` (default `200`)
- the request reached the cache: no guard, no `.vars(...)` function and no `onRequest` or `onBeforeValidation` hook of the
  application, a router or the route answered it first. An `onBeforeHandler` hook runs after the cache, so its answer is
  stored
- the request is not private (see below), and did not say `Cache-Control: no-store`
- neither the route nor the response varies on `*`
- every other header the response names in `Vary` is in the route's `vary`, also when the route has its own `key`.
  `Origin` and `Accept-Encoding` do not count
- the handler did not write its own `Cache-Control` header
- the response sets no cookie, unless the route says `privacy: 'public'`
- the payload is no larger than `maxEntrySize`; a response with no body at all is stored for a `HEAD` only
- a payload that streams, such as a `ReadableStream`, a Node stream or a `Blob`, was sent whole: see "Streamed responses"
- on a route with tags, the store gave the tags' versions before the handler ran. A read that failed, or a request with
  `Range`, `If-Match` or `If-Unmodified-Since`, leaves them unknown: the response is not stored, and `onSkip` hears
  `unknown-tag-versions`

A hit replays the stored status code and headers. Connection-specific headers (the ones the response's own
`Connection` names included), `Set-Cookie`, `Content-Length` (a `HEAD`'s is kept), `Date`, `Age`, `traceresponse`,
`Access-Control-*` and the cache status header are never stored, so each response gets its own. A header that an
earlier hook already set for the current request is kept over the stored one, and `Vary` is merged, never replaced.

A route with no `ttl` stores nothing. It still sends an `ETag`, so clients can revalidate, and whatever policy it
declared: `@CacheControl({ noCache: true })` sends `Cache-Control: no-cache`, while `@CacheControl()` alone has no
directive to send and sends no `Cache-Control`.

### Streamed responses

A stream is copied while it is sent, and stored when it ends. The client sees the end of the body once the entry is
written, so a request sent after that is a hit. A client that knows the length has its last byte a moment earlier: one
that closes its connection right then may leave before the stream ends, and nothing is stored.

Nothing is stored when the client leaves midway, when the source fails, or when the body does not have the length its
`Content-Length` announced. A stream that announces more than `maxEntrySize` is not copied at all, and one that turns out
larger is sent on while its copy is dropped. A `HEAD` of a route that streams is never stored.

The headers leave before the body is known, so the cache generates no `ETag` for a stream: write one in the handler when
you have it. A hit carries a `Last-Modified`, as any other does.

Under Bun, the response that fills the cache is sent without its `Content-Length`: Bun drops it from a streamed body. A
hit carries it.

`SSE()` writes its own `Cache-Control`, so an event stream is never copied. For any other stream that does not end, write
one in the handler too.

### Private requests

A request is private when the route says `privacy: 'private'`, when it carries an `Authorization` header, or when
an authentication scheme identified the client some other way, a session cookie for one. A private request is
answered `Cache-Control: private`, marked `X-Cache: BYPASS`, and nothing is stored.

A route whose response is the same for every client opts out, and then no request is private to the store:

- `storeIdentified: true` stores one copy for all of them and sends `Cache-Control: private`, so no proxy keeps it. Use it
  on a route that needs a sign-in.
- `privacy: 'public'` stores it too and sends `public`, so a proxy may keep it and answer without asking your server.

```ts
// Every staff member gets the same list.
@CacheControl({ ttl: 5 * Minute, storeIdentified: true })
```

"The same" covers the headers, those a hook adds included. Authentication and guards run before a stored response is
served; a check inside the handler does not.

A response that sets a cookie is taken for one client's too, and is not stored: the request that starts a session
is not authenticated yet, so nothing else would keep its body out of the store. `privacy: 'public'` stores it, and
the cookie itself still never goes to the store.

### The handler decides for its own response

A `Cache-Control` header written by the handler is left as written, and that response is not stored. An `ETag`
or `Last-Modified` written by the handler is kept and becomes the stored validator. The two restrictive forms
are the exception: `noStore` always writes `no-store`, and `@CacheControl(false)` the full set of no-cache headers.

### Responses the route does not cache

A status outside `statusCodes`, such as an error's, a method outside `methods`, or an answer given before the cache runs
gets nothing permissive from the policy: no `Cache-Control`, no `ETag`, no `Last-Modified`. A `noStore` route still says
`no-store` on those responses. `Vary` goes on every response of the route; for the `tagHeader`, see "Tags for a CDN". A
hook that answers for one caller writes its own `Cache-Control`, such as `no-store`: a CDN may keep a response that has
none.

## Requests

| Request                                  | Effect                                                                                                                                                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Cache-Control: no-cache`, `max-age=0`   | Not answered from the store. The fresh response is stored. On a route with tags the store is still read, for the tags' versions, and the entry is not served.                                                                   |
| `Cache-Control: no-store`                | Not answered from the store, and the response is not stored.                                                                                                                                                                    |
| `Cache-Control: max-age=N`               | An entry older than `N` seconds is a miss, never a stale answer.                                                                                                                                                                |
| `Cache-Control: min-fresh=N`             | An entry with less than `N` seconds of freshness left is a miss.                                                                                                                                                                |
| `Cache-Control: max-stale=N`             | Served the stale entry the route keeps, at once. See "Stale entries".                                                                                                                                                           |
| `Cache-Control: only-if-cached`          | Answered from the store, or `504` when nothing fresh is. Never waits.                                                                                                                                                           |
| `Pragma: no-cache`                       | Read only when the request has no `Cache-Control` header.                                                                                                                                                                       |
| `If-None-Match` on a `GET` or `HEAD`     | `304` when it matches, on a hit and on a miss alike.                                                                                                                                                                            |
| `If-Modified-Since` on a `GET` or `HEAD` | `304` when it matches, on a hit. On a miss, see below.                                                                                                                                                                          |
| `Range` on a `GET`                       | Not answered from the store: the handler serves the range, and a part is never stored. On a route with tags, a whole `200` the handler answers is not stored either. Under `only-if-cached`, the stored whole body, or `504`.   |
| `If-Match`, `If-Unmodified-Since`        | Not answered from the store: the handler evaluates them, as a cache must not. On a route with tags, a whole `200` the handler answers is not stored. Under `only-if-cached`, `504`, whether the store holds the content or not. |

Directive names are matched case-insensitively. `If-None-Match` wins over
`If-Modified-Since` when both are sent. On a miss, `If-Modified-Since` is compared only with a `Last-Modified`
the handler wrote. The one the cache stamps is as old as the response itself, and would match a copy from earlier
in the same second whatever had changed.

Of the stored headers, a `304` answered from the store carries only `Cache-Control`, `Content-Location`, `ETag`,
`Expires`, `Last-Modified`, `Vary` and the `tagHeader` the entry holds, next to its own `Age` and status header. A `304` on a miss is the handler's
own response with the body and `Content-Length` taken off, so it keeps that response's other headers,
`Content-Type` included. A `HEAD` hit carries the length of the body its handler returned or, when that is empty, the
`Content-Length` the handler declared, if any.

The status header is `X-Cache` by default, renamed with `.statusHeader(...)`:

| Value    | Meaning                                                                                                                                                                |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HIT`    | Answered from the store, with the stored body or with a `304`.                                                                                                         |
| `MISS`   | The handler ran. The response was stored if it qualified.                                                                                                              |
| `STALE`  | Answered with an entry past its `ttl`, under `staleWhileRevalidate` or `staleIfError`.                                                                                 |
| `BYPASS` | Not answered from the store: a private request, a request directive, a `Range`, `If-Match` or `If-Unmodified-Since` request, `vary: ['*']`, or `@CacheControl(false)`. |

A request whose method is not in `methods` gets no status header at all: the cache has nothing to say about it.
An observer still hears of it, as `onBypass` with `reason: 'method'`.

## `@CacheControl` options

| Option                                                                     | Meaning                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ttl`                                                                      | How long a response is fresh: the entry's lifetime in the store and the `max-age` sent, in whole seconds rounded down. At least one second. Without it nothing is stored.                                                                              |
| `sharedMaxAge`                                                             | Sent as `s-maxage`.                                                                                                                                                                                                                                    |
| `staleWhileRevalidate`                                                     | How long past `ttl` an entry is still served while the handler produces a fresh one. Honoured by the store, and sent unless the route says `noCache`: see "Stale entries".                                                                             |
| `staleIfError`                                                             | How long past `ttl` an entry stands in for a `500`, `502`, `503` or `504` the handler produces. Honoured by the store, and sent unless the route says `noCache`: see "Stale entries".                                                                  |
| `noStore`                                                                  | Sends `no-store` on every response of the route, errors included, over the handler's own `Cache-Control`, and stores nothing.                                                                                                                          |
| `noCache`, `mustRevalidate`, `proxyRevalidate`, `noTransform`, `immutable` | The directive of the same name. `mustRevalidate` and `proxyRevalidate` also turn stale serving off; `noCache` is for browsers and proxies, and the store does not go by it.                                                                            |
| `privacy`                                                                  | What `Cache-Control` says. Unless `storeIdentified` says otherwise, `'private'` also keeps the response out of the store, and `'public'` stores it for an identified client. Only `'public'` stores a response that sets a cookie.                     |
| `storeIdentified`                                                          | `true` stores one copy for every client, identified ones included, and sends `private` unless `privacy` says `'public'`. Default: `true` for a `'public'` route, else `false`. See "Private requests".                                                 |
| `vary`                                                                     | Request headers the response depends on. Added to `Vary`, and their values become part of the default key. `['*']` is never stored. A response whose own `Vary` names a header missing here, other than `Origin` and `Accept-Encoding`, is not stored. |
| `varyByQuery`                                                              | The query parameters the default key carries. Others, `utm_source` for one, do not fragment the cache. `[]` leaves the whole query out. Unset, the install's list applies, else the whole query.                                                       |
| `tags`                                                                     | What the entry is stored under, for `@CacheInvalidate` and `HTTPCacheStore.evictByTag`: a list of non-empty strings, or a function of the request that returns one. See "Invalidation".                                                                |
| `lock`                                                                     | `false` lets every concurrent miss run the handler, and keeps the route out of the lock across replicas. On by default: see "One handler run per miss".                                                                                                |
| `etag`                                                                     | `false` sends no generated `ETag`. Storing does not depend on it.                                                                                                                                                                                      |
| `methods`                                                                  | Methods whose responses are cached. Default `GET`, `HEAD`. Case-insensitive.                                                                                                                                                                           |
| `statusCodes`                                                              | Statuses that are cached, and replayed as they were. Default `200`.                                                                                                                                                                                    |
| `key`                                                                      | Derives the store key instead of the default, and is used as given: it tells the methods apart itself. See "Keys".                                                                                                                                     |
| `etagGenerator`                                                            | Hashes the payload for this route, instead of the one given to `HTTPCaching`.                                                                                                                                                                          |

`@CacheControl(false)` turns caching off for a route under a class-level `@CacheControl`, and sends
`Cache-Control: no-store, max-age=0, must-revalidate, proxy-revalidate` with the matching `Expires`, `Pragma` and
`Surrogate-Control`.

Caching an unsafe method is allowed and is yours to get right: the default key never reads the body, so a
`POST` listed in `methods` is answered with whatever the first `POST` to that URL produced, unless `key` tells
the requests apart.

## Keys

The default key is the method and the URL with its query parameters sorted, so `?a=1&b=2` and `?b=2&a=1` share an
entry, and a `GET` and a `HEAD` have one each. With `varyByQuery`, only the parameters named count:
`@CacheControl({ ttl: 1 * Minute, varyByQuery: ['page', 'q'] })` gives `/pets?page=2&utm_source=mail` and
`/pets?page=2` one entry. With `vary`, the value of each listed request header is appended, which gives one entry per
combination.

A handler that picks its answer by a request header says so in `Vary`, and the route lists the same header in `vary`:

```ts
@CacheControl({ ttl: 1 * Minute, vary: ['Accept-Language'] })
```

Without it the response goes out and is not stored, and `onSkip` hears `uncovered-vary`: stored, it would answer a
client it was not made for. A route with its own `key` lists the header too, and its `key` still has to read it. The
body of a thrown error is negotiated on `Accept`, so a route that stores one, such as a `404` in `statusCodes`, lists
`Accept`.

A `key` function is used as given, and the method is part of the key only if it puts it there. One that does not read
`req.method` gives a `GET` and a `HEAD` one entry, and a route with its own `HEAD` handler then answers a `GET` with it.

Routes selected by a constraint, a version or a host, share their URL with the routes selected otherwise, and so
would share a key. Such a route with a `ttl` must list the constraint's header in `vary`, or have its own `key`.
Otherwise `app.bootstrap()` fails.

```ts
@CacheControl({ ttl: 1 * Minute, vary: ['Accept-Version'] })
```

## Invalidation

Eviction is by tag. A route names the tags its entries are stored under, and a mutating route names the tags it
evicts; every entry stored under any of them goes, whatever route stored it, whatever its key or `Vary` variant.

```ts
@CacheControl({ ttl: 5 * Minute, tags: ['pets', 'catalogue'] })
@Get('/')
list() {}

// After a 2xx or a 3xx, so a form post answered with a redirect evicts as well.
@CacheInvalidate({ tags: ['pets'] })
@Put('/:id')
update() {}
```

A handler can save its change and then fail, on a message it cannot publish for one. Such an answer evicts nothing
unless the route sets `evictOnError`, which evicts on a `4xx` and a `5xx` too:

```ts
@CacheInvalidate({ tags: ['pets'], evictOnError: true })
@Put('/:id')
update() {}
```

- A request that a guard or validation refuses still evicts nothing.
- A change that fails before it saves anything evicts as well, and every entry under its tags is then a miss. Prefer tags
  that cover little, such as the one product below.
- The memory store keeps a small counter for each tag ever evicted, and a change answered with a `404` evicts its tag
  too. With that store, do not build the tag from an id the client chose: any id that passes validation would add a
  counter. Use a fixed tag there.
- When the request times out, the eviction runs as the `503` goes out. A change saved after that is not covered: a read
  in between can store the old data again.

A function of the request names the tags for each request, so one product's page is evicted alone:

```ts
@CacheControl({ ttl: 5 * Minute, tags: req => [`product:${req.param('id')}`] })
@Get('/:id')
show() {}

// Evicts the page of the product it changed, and no other.
@CacheInvalidate({ tags: req => [`product:${req.param('id')}`] })
@Put('/:id')
update() {}
```

The two functions must name a tag the same way, and they are not handed the same request:

- On a route that caches, the function runs for each request that reads the store, before the request is validated. `req`
  holds what the client sent: `req.param('id')` of `/products/042` is `'042'`.
- On a route that evicts, it runs once, after validation and before the handler. `req` holds the converted values: a
  route that validates `id` as an integer reads `42`.
- A route that accepts several spellings of one value normalizes it in both functions, so that `042` and `42` are one
  tag. With `id` validated as an integer, `` `product:${Number(req.param('id'))}` `` does it.
- A malformed value reaches the caching function as sent. Do not throw on it: validation answers it with a `400`.
- A function that throws fails the request, and so does one that returns anything but a list of non-empty strings, with
  `ErrConfiguration`. On a route that evicts, the handler has not run, so nothing has changed.
- An empty list is allowed. The response is stored under no tag, and a change that names none evicts nothing.

A tag is a key in the store, and the observers hear it in `onStore`, `onInvalidate` and `onError`. Name tags from a
bounded set, such as the ids of the products you hold, or set `tagTtl` on the Redis or Keyv store: those two keep a
marker for each tag a response was stored under, and the memory store a counter for each tag evicted. Never build a tag
from personal data or a secret.

A service evicts the same way, through the store. Provide the store under `HTTPCacheStore` and hand the token
to `HTTPCaching`; anything can inject it then — a message consumer, a job, another route's handler. Here it is the
Redis store, on the connected `client` from the `RedisHTTPCacheStore` section below:

```ts
import { HTTPCaching, HTTPCacheStore } from '@caffeinejs/caching/http'
import { RedisHTTPCacheStore } from '@caffeinejs/caching/store/redis'
import { Configuration, Injectable, Provides } from '@caffeinejs/di'

@Configuration()
class CacheConfig {
  @Provides(HTTPCacheStore)
  httpCacheStore(): HTTPCacheStore {
    return new RedisHTTPCacheStore(client)
  }
}

app.use(HTTPCaching(b => b.store(HTTPCacheStore)))

@Injectable([HTTPCacheStore])
class PetsConsumer {
  constructor(private readonly cache: HTTPCacheStore) {}

  async onPetChanged() {
    await this.cache.evictByTag('pets')
  }
}
```

A decorated class registers when its module is imported: the application's container reads it at
`app.bootstrap()`, before `HTTPCaching` resolves the token.

An eviction gives each tag a new version, and does not walk the entries: it costs the same whether a tag covers one
entry or a million. An entry that recorded the old version is gone the next time it is read, and is dropped by its own
`ttl` at the latest. A response whose handler began before an eviction is not served after it; see "Limits" for the
narrow case that stays.

### Tags for a CDN

A CDN or Varnish in front of the application purges by the same idea, under the name cache tags or surrogate keys.
`tagHeader` sends each response's tags in the header the CDN reads. The tags are joined with a space under
`Surrogate-Key`, as Fastly reads them, and with a comma under any other name; `format` writes the value instead:

```ts
HTTPCaching(b => b.store(store).tagHeader({ name: 'Surrogate-Key' })) // Fastly: "catalog pets"
HTTPCaching(b => b.store(store).tagHeader({ name: 'Cache-Tag' })) // Cloudflare: "catalog,pets"
HTTPCaching(b => b.store(store).tagHeader({ name: 'xkey', format: tags => tags.join(' ') })) // Varnish
```

- It goes on every response the route gives to a method it caches, whatever its status, the `304`s included. An answer
  a hook gives before the cache runs, such as a rate limiter's `429`, carries none. A response that is private or
  `no-store`, by the route or by a `Cache-Control` the handler or a hook wrote, carries none either, and so do a
  request that named no tag and one from an identified client on a route without `privacy`, whatever the handler writes:
  set `privacy: 'public'` to tag those. It replaces a header of that name the handler or a hook wrote.
- A hit carries the header of the entry it serves: the tags of the request that stored it, which its eviction goes by.
  An entry stored before `tagHeader` was set or changed keeps the header it holds until it expires.
- A `format` of your own answers for the CDN's separator and limits, and for encoding a tag read from the request. A value that is not
  a valid header field value, or a `format` that throws, leaves the header out of the response and of its entry, and
  `onError` is told with the operation `tag-header`.
- The tags reach every client the CDN does not remove the header for.
- An eviction does not purge the CDN.

## One handler run per miss

Concurrent requests that miss on one key run the handler once. The first to miss leads and runs the handler; the
requests behind it wait for what it stores, up to `lockTimeout` (default ten seconds), and are served that. When the
leader stored nothing — a private response, an error, a cookie, a write that failed — they run the handler
themselves. The wait is in this process: with several replicas, each runs the handler once, unless `lock` is given:
see "One handler run per miss, across replicas".

`@CacheControl({ lock: false })` takes a route out of it. When the handler streams, the requests behind the leader wait
until its whole body was sent, or until it passes `maxEntrySize`: turn the lock off where the first client may read
slowly. A request that waited in vain runs the handler, and does not store a stream of its own.

## One handler run per miss, across replicas

Give `HTTPCaching` a `lock` that the replicas share, and the misses that overlap one handler run on any replica are
answered by that run. A `DistLock` from `@caffeinejs/distlock` is one as it is:

```ts
createWebApplication({ adapter: node() })
  .install(DistributedLock(d => d.backend(new RedisLockBackend(lockClient))))
  .use(HTTPCaching(b => b.store(store).lock(DistLock)))
```

The first miss on each replica takes the lock. Holding it, that request reads the store once more: it is served the
entry another replica stored meanwhile, or it runs the handler and releases the lock once its write settled. The
requests behind it on its own replica wait on it as they always do.

An `HTTPCacheLock` has one method, `acquire(key, { signal })`. It waits until `key` is free and resolves with an
`HTTPCacheLease`, whose `release()` gives the key back and must do nothing once the lease lapsed and another holder took
the key. The lock owns its timing: how long it waits, how long a lease lasts, and whether it renews one. `acquire`
rejects when the lock gives up, and should reject when `signal` aborts, which it does at the end of the request and at
`lockTimeout`.

The cache waits for `acquire` at most `lockTimeout`, whatever the lock does with the signal, and releases a lease that
arrives later. A lock that rejects, gives up, or does not answer by then is reported to `onError` as `lock`, and the
request runs the handler without it. `DistLock` warns on its own logger at each failed attempt, so during a lock outage
it logs at the request rate. To keep that out of the application's logs, give the cache a lock service of its own:

```ts
const cacheLock = new CaffeineDistLock(new RedisLockBackend(lockClient), DEFAULT_DIST_LOCK_OPTIONS, newNoopLogger())

HTTPCaching(b => b.store(store).lock(cacheLock))
```

The lock key is `http-cache:` and a SHA-256 of the store key: the lock server, its logs and its traces get the digest,
never the URL or a `Vary` header value, though one who can guess a key can recognize its digest. Lock keys carry no
application name, so replicas of one application share them, and applications that must not wait on each other need
lock servers, or databases, of their own: applications that share a lock server and route paths wait on each other.
Give the lock to one install per route: two installs over one route given the same lock make each miss wait until the
lock gives up or `lockTimeout`.

A request that `staleWhileRevalidate` lets be answered stale never takes the lock: each replica revalidates once.

The lock relies on a store that returns the latest write it acknowledged, such as one Redis server. A store that reads
from a lagging replica hides the holder's write, and the waiting replicas then run the handler.

### Sizing `lockTimeout`

On a replica, the lock's wait, the store read, the handler run and the write all count against `lockTimeout`, from the
first miss. A run whose response streams lasts until its body was sent; its lease goes back at `lockTimeout` even when the
client is still reading. Size it for the lock's wait plus the handler run, and make the lock wait on a replica longer than the
holder's run:

- Other replicas are served the holder's entry only when their lock's wait outlasts the holder's run. A replica's own
  followers are served only when its lock's wait plus its run fit in `lockTimeout`. Past either, that replica runs
  unlocked runs, and each replica whose lock gave up reports `lock`.
- With many replicas, the waiting ones take the lock one at a time, each with a `get` and a release. The ones at the back
  of the queue may reach the end of their wait and run, though the entry is stored.

### Limits of the lock

Only the runs that overlap are joined. Beyond that:

- **A lock that does not answer**, or waits past `lockTimeout`: every locked miss waits `lockTimeout`, then the leader
  and every request behind it on that replica run the handler at once. That is worse than no lock: one run per request
  after a stall, instead of one run per replica.
- **A lock that gives up before the holder stored:** that replica runs the handler without reading the store, even when
  the holder stores a moment later.
- **A holder that dies:** the waiting replicas wait until its lease lapses or their wait ends, then run.
- **A run that stores nothing**, such as a `5xx`, a response the policy does not store, or a refused write: the next
  replica takes the lock and runs, one replica after another, so a `staleIfError` answer on those replicas comes after
  the runs ahead of them. The requests behind the leader on its own replica run the handler, as without a lock, unless
  the leader's `5xx` was replaced by a stale entry: those the route covers are then served that entry, as without a lock.
- **The lease is the lock's.** A lease that lapses while its holder still runs lets the next replica run. With a lock
  that renews, a handler that never returns keeps the key taken until its process ends; `handlerTimeout` bounds it.
- **A waiting leader whose client leaves:** `acquire`'s signal aborts, and the server still runs its handler, without
  the lock. That run answers the requests behind it.
- **A waiting leader whose handler timeout answers it:** the handler does not run. The requests behind it run the
  handler, or are served the stale entry that replaced the `503`, when the route covers them.
- **A release that fails** is reported when it settles, which may be after the response, and may leave the key taken
  until the lease lapses. A release that never settles is never reported, and keeps its lease object alive until the
  lock's client settles it; so does the release of a lease from an `acquire` that never settles.
- **A write given up on after `storeTimeout` that still lands:** the release may come before the write.

## Stale entries

Past its `ttl` an entry is not fresh, and by default not served. The two windows a route declares change that,
for the server-side store as well as for caches downstream:

- `staleWhileRevalidate: 30 * Second` — for thirty seconds past `ttl`, the first request to find the entry stale runs
  the handler, and the requests behind it are served the stale entry at once instead of waiting for it. Nobody
  on a route with `lock: false`: there is no leader to wait on, and the entry is a miss.
- `staleIfError: 10 * Minute` — for ten minutes past `ttl`, a `500`, `502`, `503` or `504` the handler produces goes out
  replaced by the entry: its status, its headers over the error's, its payload. The requests waiting on that
  handler run are served it too. Nothing is stored.

A stale answer is marked `X-Cache: STALE`, with an `Age` above `max-age`. The store keeps an entry for `ttl`
plus the longest of the two windows. Neither applies under `mustRevalidate` or `proxyRevalidate`,
neither to `only-if-cached`, and neither to a request whose `max-age` or `min-fresh` the entry does not meet.

A request that says `max-stale` is served an entry past `ttl` at once, with no handler run and no wait, as long
as the route keeps it and it is stale by no more than the directive says — any amount for the bare directive.
`only-if-cached` then gets the entry rather than `504`. `mustRevalidate` and `proxyRevalidate` still forbid it.

Under `noCache` both windows work in the store, and the header does not announce them: a browser asks again each time,
and may get a stale entry during an outage. A reload, which sends `max-age=0` or `no-cache`, is never answered from the
store and gets the error.

## Installing

`HTTPCaching` takes an options object or a builder callback. The callback's second argument is the setup
context, with the `container` and the application `logger`.

```ts
.use(
  HTTPCaching((b, { logger }) =>
    b
      .store(new MemoryHTTPCacheStore({ max: 1_000, maxSize: 64 * MiB }))
      .statusHeader('X-Cache')
      .varyByQuery(['page', 'q'])
      .maxEntrySize(1 * MiB)
      .tagHeader({ name: 'Surrogate-Key' })
      .storeTimeout(250 * Millisecond)
      .lockTimeout(5 * Second)
      .observer(loggingCacheObserver(logger)),
  ),
)
```

| Option          | Meaning                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`         | The `HTTPCacheStore`, or a token it is bound under. Required.                                                                                                                 |
| `etagGenerator` | The function hashing a payload into an `ETag`, or a token. Defaults to an internal SHA-1 hash.                                                                                |
| `observer`      | A `CacheObserver`, or a token. See "Observing".                                                                                                                               |
| `statusHeader`  | The cache status header's name. Default `X-Cache`.                                                                                                                            |
| `varyByQuery`   | The query parameters the default key carries, for every route that does not list its own.                                                                                     |
| `maxEntrySize`  | The largest payload stored, a count of bytes such as `1 * MiB`; `'1mb'` in configuration. Default 24 MiB. A larger response goes out and is not stored, and `onSkip` is told. |
| `storeTimeout`  | How long one store call may take. Default two seconds. See "When the store fails".                                                                                            |
| `lockTimeout`   | How long a request waits for another's handler run. Default ten seconds. With `lock`, also the longest the cache waits for it.                                                |
| `lock`          | A lock the replicas share, or a token. See "One handler run per miss, across replicas".                                                                                       |
| `tagHeader`     | The header that names each response's tags to a CDN, and optionally the function that writes its value. Off by default. See "Tags for a CDN".                                 |

`store`, `etagGenerator`, `observer` and `lock` each take the value or a container token. A token bound to nothing fails
at `app.bootstrap()`, and so does a missing `store`. Nothing is bound into the container for you.

It installs on the whole application, or on one route group with `router.use(HTTPCaching(...))` or
`@Use(HTTPCaching(...))`, each install with its own store and settings. A group that declares caching and
installs nothing, under an application that installs nothing, starts, and is served uncached.

Order matters in two places:

- Install it after the authentication gate, `.use(authentication())`. Guards run before the cache, on a hit as
  well as on a miss, so a cached response never skips authorization.
- Install it before `compression()`, in the same slot or an outer one, so the store holds identity bytes and each
  answer is compressed for the client asking, hit or miss. Installed after it, it stores none of the answers
  `compression()` coded, unless the route's key varies on `Accept-Encoding`.

A response that carries a `Content-Encoding` other than `identity` is stored only when the key tells codings apart:
`vary: ['Accept-Encoding']`, or a `key` function. An entry stored in a coding is served only to a request whose
`Accept-Encoding` accepts that coding; any other request is a miss.

The default `ETag` is a strong tag hashed from the payload before any content-coding. Behind `compression()`, the one
tag goes out with every coding. A `HEAD` with an empty body gets none.

## Stores

### `MemoryHTTPCacheStore`

An LRU in the process. `max` caps the number of entries (default 500); `maxSize` caps the summed size of
payloads and headers, a count of bytes such as `64 * MiB`. It also takes a pre-built `LRUCache` for the
settings those two do not cover. Each replica has its own, so an eviction on one replica does not reach the
others.

Needs `lru-cache`, an optional peer loaded only when you import this path. Your application owns the copy, which
is what lets a pre-built `LRUCache` you construct be recognised as one.

### `RedisHTTPCacheStore`

For Redis 7.2 or later, the oldest version `@redis/client` supports, or Valkey 8 or later. Needs `@redis/client`, an
optional peer that is loaded only when you import this path.

```ts
import { RedisHTTPCacheStore } from '@caffeinejs/caching/store/redis'
import { createClient } from '@redis/client'

const client = createClient({ url: process.env.REDIS_URL, disableOfflineQueue: true })
client.on('error', () => {})
client.connect().catch(() => {})

const store = new RedisHTTPCacheStore(client, { prefix: 'myapp:cache:' })
```

- A client from `createClient()` and one from `createCluster()` both fit.
- Set `disableOfflineQueue: true`. By default the client queues commands while the server is away, so each store
  call lasts until `storeTimeout`, and a request waits for each one it makes: a read and a write on a miss. With
  it, a call fails at once, and the request goes on as "When the store fails" says.
- Do not wait for `connect()`: it does not return while the server is down, so an application that awaits it does
  not start either. The client keeps connecting in the background.
- Listen for `error`. The client emits it each time the connection fails, and Node.js ends the process on an
  `error` event nobody listens for. The cache reports the calls that fail meanwhile.
- Every call carries the signal the cache hands it, so a command a request gave up on is taken out of the
  client's queue. On a single-server client that keeps the client's own command options; a cluster client has
  no way to bind a signal without replacing them, so there a call runs under `storeTimeout` and not the client's
  command timeout.

"Both Redis stores" below says the rest.

### `BunRedisHTTPCacheStore`

For Redis 7.2 or later, the oldest version Bun's client supports, or Valkey 8 or later. Runs on the client built into Bun,
so it needs no package at runtime. TypeScript needs `@types/bun`, an optional peer.

```ts
import { BunRedisHTTPCacheStore } from '@caffeinejs/caching/store/redisbun'
import { RedisClient } from 'bun'

const client = new RedisClient(process.env.REDIS_URL, { enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 })
client.connect().catch(() => {})

const store = new BunRedisHTTPCacheStore(client, { prefix: 'myapp:cache:' })
```

- Set `enableOfflineQueue: false`, and do not wait for `connect()`, for the reasons `RedisHTTPCacheStore` gives for its
  own client.
- Set `maxRetries`. By default the client stops reconnecting after 20 attempts, about half a minute. From then on every
  command fails, even once the server is back, until something calls `connect()` again.
- Leave `idleTimeout` unset: the client does not reconnect after it closes an idle connection.
- It reaches one server. It does not support a cluster.
- It takes no signal. A request that gives up stops waiting and sends no further command, but a command already handed
  to the client still runs.

### Both Redis stores

- They keep the same keys and entries: instances on Node.js and on Bun share one cache under the same `prefix`.
- The client is yours. The store never connects, closes or reconnects it.
- An entry is one string: its metadata, then the payload as the bytes it was given. A tag is a marker: a random value under a
  key of its own, which an eviction replaces. A read is one round trip: the entry and the markers of the
  request's tags go out together. It is two when the entry carries a tag the request does not name. A write is one when it has no tags or every tag has a marker, and two when one is new: that marker is
  created first, and read back, a third, when another write created it meanwhile. An eviction is one.
- It never sends `SCAN`, `KEYS`, `FLUSHDB`, `FLUSHALL`, `MULTI`, a script, or a command naming two keys, so it
  is safe on a cluster and on a shared server.
- `tagTtl` is how long a tag marker is kept, and defaults to never expiring, as `0` does; anything but a
  non-negative duration is refused with `ErrRedisCache`. Set it only to bound how many markers the server holds, and
  keep it well above your longest `ttl` plus the longest stale window: a marker that lapses takes every entry recorded
  under it down, so the entries under a tag miss at least once per `tagTtl`. Keep it above the longest your handlers run
  too: see "Limits".
- Run the server with `noeviction` or a `volatile-*` policy. Under `allkeys-*` the server may drop a tag's marker,
  which costs hits: the entries under that tag miss once. An entry evicted earlier does not come back.
- `prefix` is put in front of every key as given, with no separator of the store's own: `''` puts nothing in
  front. It may not contain `{` or `}`: `ErrRedisCache`. A tag may, since no command names two keys: a brace only
  picks the cluster slot of that tag's marker.
- Give it a `prefix` that no older version of the store used. Those kept each entry in a hash, which this one cannot read,
  and some kept a counter under each tag, so their evictions fail on a marker.

### `KeyvHTTPCacheStore`

For a `Keyv`, or a cache-manager cache, whose stores are `Keyv`s. Both fit as they come, so the only thing you
supply is the cache:

```ts
import { KeyvHTTPCacheStore } from '@caffeinejs/caching/store/keyv'
import { createCache } from 'cache-manager'

const store = new KeyvHTTPCacheStore(createCache({ stores: [new Keyv({ store: new KeyvRedis(url) })] }))
```

Provide it where the rest of your wiring lives, and hand `HTTPCaching` the token. Providing the cache itself under
a token of its own lets the rest of the application inject it too:

```ts
import { HTTPCaching, HTTPCacheStore } from '@caffeinejs/caching/http'
import { KeyvHTTPCacheStore } from '@caffeinejs/caching/store/keyv'
import { Configuration, Provides, token } from '@caffeinejs/di'
import { createCache, type Cache } from 'cache-manager'

const kCacheManager = token<Cache>('cacheManager')

@Configuration()
class CacheConfig {
  @Provides(kCacheManager)
  cacheManager(): Cache {
    return createCache({ stores: [new Keyv({ store: new KeyvRedis(url) })] })
  }

  @Provides(HTTPCacheStore, [kCacheManager])
  httpCacheStore(cache: Cache): HTTPCacheStore {
    return new KeyvHTTPCacheStore(cache)
  }
}

app.use(HTTPCaching(b => b.store(HTTPCacheStore)))
```

`Cache` here is cache-manager's, not the `Cache` contract `@caffeinejs/caching` exports.

Both backends live behind the one `store/keyv` path — cache-manager's own `stores` are `Keyv`s, so there is
nothing separate to import for it. Each is an optional peer: bring whichever one your application already uses,
and neither is installed for you. The ranges are `cache-manager@^7` and `keyv@^5`, which is what the store's ttl
handling is written against. An adapter must be a release for Keyv 5 as well: the examples' `KeyvRedis` is
`@keyv/redis@^5`, since `@keyv/redis` 6 requires Keyv 6.

- The cache is yours. The store never creates, connects or disconnects it.
- An entry is one JSON string, so any Keyv adapter — Redis, SQLite, a compression layer — round-trips it. A
  `Buffer` payload travels as base64 and comes back byte for byte.
- Keys are `${prefix}e:${key}` for entries and `${prefix}t:${tag}` for tag markers. `prefix` is put in front as
  given, with no separator of the store's own, and `''` puts nothing in front.
- A tag is a marker rather than a counter, since neither library has an atomic increment: an eviction writes a
  fresh value for the tag, and entries recording the old one read as absent. A marker that is gone, lapsed or
  dropped by a backend that evicts under memory pressure, counts as changed too: an entry stored before an
  eviction of a tag it carries is not served again, bar the case under "Limits". A write under a tag that has no
  marker yet first reads that marker and then writes it.
- `tagTtl` is how long a tag marker is kept, and defaults to never expiring, as `0` does; anything but a
  non-negative duration is refused with `ErrKeyvCache`. Set it only to bound the marker keyspace, and keep it
  well above your longest `ttl` plus the longest stale window — a marker that lapses takes every entry recorded
  under it down, so the entries under a tag miss at least once per `tagTtl`. Keep it above the longest your handlers
  run too: see "Limits".
- Neither library takes an `AbortSignal`. A call the cache has given up on still runs to completion in the
  background; `storeTimeout` bounds the request, not the work.
- Both hide failures by default, which costs you the cache's error reporting. cache-manager's `get` reads a
  broken store as a miss, so `observer.onError` never hears about it. Keyv resolves rather than rejects unless
  you build it with `throwOnErrors: true` — do that if you want store failures observed, and an eviction never missed over one:
  see "Limits".

### Your own

Implement `HTTPCacheStore` from `@caffeinejs/caching/http`:

```ts
type HTTPCacheTagVersions = ReadonlyMap<string, string | undefined>

interface HTTPCacheRead {
  entry?: HTTPCacheEntry
  versions: HTTPCacheTagVersions
}

interface HTTPCacheStore {
  get(key: string, options?: { tags?: readonly string[]; signal?: AbortSignal }): Promise<HTTPCacheRead>
  put(
    key: string,
    entry: HTTPCacheEntry,
    options: { ttl: Duration; tags?: HTTPCacheTagVersions; signal?: AbortSignal },
  ): Promise<void>
  evictByTag(tags: string | readonly string[], options?: { signal?: AbortSignal }): Promise<void>
}
```

- An entry past its `ttl` is left out of the read (`entry` is `undefined`), and so is one stored under a tag evicted
  since. A `ttl` that is not positive stores nothing.
- The `tags` a read is handed are the route's tags. Which entry the read answers never depends on them. `versions`
  holds one version for each of those tags, with or without an entry, and none for a tag the read did not name. A tag
  the store holds no version of yet has the version `undefined`. A read never gives a tag a version.
- `put` is handed the versions the read answered before the handler ran. An eviction since then hides the entry: `put`
  may leave it out, or store it and hide it when it is read.
- `evictByTag` hides every entry stored under the tags, and every one put later under versions read before the call. A
  tag nothing was stored under is not an error.
- A `Buffer` payload comes back a `Buffer`, byte for byte; a string comes back a string.
- A call whose signal is aborted stops what it can and rejects; one made with a signal already aborted rejects
  and does nothing.

If your backend can stand in for a `Keyv`, `KeyvHTTPCacheClient` is the smaller seam to implement instead:
`get(key)` and `set(key, value, ttl)`, with `KeyvHTTPCacheStore` doing the rest.

`describeHTTPCacheStoreContract` in `caching/http/store.testkit.ts` is the contract as a Vitest suite; every
store here passes it.

## When the store fails

A store that rejects never fails a request. A failed `get` is a miss, a failed `put` or eviction is skipped, and
the response the handler produced goes out unchanged. After a failed `get`, a response with tags is not stored: without
their versions, an eviction while the handler ran could not be told from one before it. Each failure goes to
`observer.onError`. Without an observer
listening for it, the failure is logged on the application logger, at most once a minute for each operation.

An eviction that failed is not retried, so the older response can be served for as long as the route keeps it: its
`ttl`, and any stale window after it. `onError` hands its `tags`, for the application to pass to `evictByTag` once the
store is back; evicting twice only costs a miss. An observer with an `onError` replaces the default log: compose it with
`loggingCacheObserver` to keep one, which then writes every failure.

A store that never answers is bounded by the signal each call carries. A read is bounded by the request's own
signal — the client gone, or the server's handler timeout — and by `storeTimeout`; a write or an eviction by
`storeTimeout` alone, since the entry is for the requests that follow and the eviction follows a mutation that
already went through. A call past `storeTimeout` is given up on and reported like a rejection, with an
`ErrCacheStoreTimeout`. The default is two seconds. A read given up on because the request is over is not reported.

```ts
HTTPCaching(b => b.store(store).storeTimeout(250 * Millisecond))
```

## Observing

A `CacheObserver` is told of every outcome. Every method is optional, and an observer that throws, or whose
returned promise rejects, never reaches the response. A returned promise is not awaited.

```ts
import { composeObservers, loggingCacheObserver, type CacheObserver } from '@caffeinejs/caching/http'

const metrics: CacheObserver = {
  onHit: e => hits.add(1, { route: e.route.url, revalidated: e.revalidated, stale: e.stale }),
  onMiss: e => misses.add(1, { route: e.route.url, reason: e.reason }),
  onError: e => storeErrors.add(1, { operation: e.operation }),
}

HTTPCaching((b, { logger }) => b.store(store).observer(composeObservers(metrics, loggingCacheObserver(logger))))
```

| Method           | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onHit`          | Answered from the store. `revalidated` for a `304`, `stale` for an entry past its `ttl`, `coalesced` for a request served what another's handler run stored.                                                                                                                                                                                                                                                                                                                                                                                |
| `onMiss`         | Nothing to serve: `absent`, `expired`, `stale-for-request`, `only-if-cached` (answered `504`), `not-coalesced` (waited on a handler run that stored nothing it could use), or `unacceptable-coding` (stored in a content coding the request does not accept).                                                                                                                                                                                                                                                                               |
| `onBypass`       | Not answered from the store: `method`, `disabled`, `private`, `authorization`, `authenticated`, `vary-any`, `range`, `precondition`, `no-cache`, `no-store`, `max-age-0`, `pragma-no-cache`.                                                                                                                                                                                                                                                                                                                                                |
| `onStore`        | The store took a response, with its `size` in bytes and its tags. An eviction since the request began may already hide it.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `onSkip`         | A response the policy would have stored, left out: `set-cookie`, `uncovered-vary` (the response's `Vary` names a header the route does not list, other than `Origin` and `Accept-Encoding`, or the default key does not carry its content coding), `entry-too-large`, `stream` (cut, not of its `Content-Length`, never read, or the request had waited on another's run), `empty` (no body at all, a `HEAD` excepted), or `unknown-tag-versions` (the route has tags, and the store did not answer their versions before the handler ran). |
| `onInvalidate`   | An eviction went through, with its tags.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `onStaleIfError` | A `5xx` was replaced by a stale entry. The miss was already reported; this is not a second hit.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `onError`        | A store or lock call rejected or timed out, `get`, `put`, `evict` or `lock`, with its tags for an `evict`; or a `tagHeader` value was left out of a response, as `tag-header`. A failed `lock` release is told when it settles, which may be after the response.                                                                                                                                                                                                                                                                            |

`event.key` holds the query string and the value of every `vary` header, credentials included when a route
varies on one. Do not use it as a metric attribute. `loggingCacheObserver` leaves keys out unless
`includeKeys: true`, writes at `debug` unless `level` says otherwise, and always writes a store failure at
`error`.

Observers cost nothing when absent: no event is built for a route nobody observes.

## Start-up errors

All of these fail `app.bootstrap()` with `ErrConfiguration`:

- `HTTPCaching` has no `store`, or a `store`, `etagGenerator`, `observer` or `lock` token is bound to nothing
- `ttl` is below one second, `storeTimeout` or `lockTimeout` is not a positive duration of at most
  `MAX_TIMER_DELAY` (about 24.8 days), another duration option is negative or not a number, or `maxEntrySize` is not
  a whole number of bytes
- a listed tag is not a non-empty string, or `@CacheInvalidate` names no tag
- a constrained route has a `ttl` and nothing in its key tells it from the other routes on its URL

A route that declares `@CacheControl` or `@CacheInvalidate` with no `HTTPCaching` over it starts, and is served
uncached.

## Limits

- One handler run per miss holds in one process. Replicas share a lock only when `lock` is given, and then only for
  the runs that overlap: see "One handler run per miss, across replicas".
- A `GET` already running when a mutation evicts does not leave its older response behind: the eviction hides it.
  Three narrow cases stay, all for a tag that had no marker yet when the `GET` read it, the first under that tag or
  the first since its marker lapsed. The older response is then served until its `ttl` ends; keep `ttl` short where it
  matters.
  - On the Redis stores and `KeyvHTTPCacheStore`, the eviction's marker lapsed or was dropped before the `GET` stored.
  - On `KeyvHTTPCacheStore`, the eviction landed as the store created the first marker: neither library can write only
    if absent, so that marker replaced the eviction's.
  - On `KeyvHTTPCacheStore`, the store's second look at the marker failed, and the backend reported a miss. A `Keyv` built
    with `throwOnErrors: true` reports the failure instead, and nothing is stored.
- A response that streams is held in memory while it is sent, up to `maxEntrySize`, and for a moment twice that as it is
  stored. The first request for a key holds one; on a route with `lock: false`, and for requests that say `no-cache`, each
  does.
- `MemoryHTTPCacheStore` keeps 500 entries whatever their size unless `maxSize` is given: give it one where responses are
  large.
- Writing a response of 24 MiB within the default `storeTimeout` of two seconds takes about 12 MiB/s. A slower store fails
  the write, and the end of a streamed body then comes two seconds late.
- A stale entry is served only while a handler run is under way for it (`staleWhileRevalidate`) or once one
  failed (`staleIfError`). Nothing refreshes an entry in the background.
- `max-stale` reaches only what the route keeps: a route without a stale window has nothing past `ttl` to serve.
