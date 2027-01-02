# HTTP features

What an application must know about the response, request and error features of `@caffeinejs/http` beyond what their
types say. `compression()` and `decompression()` come from `@caffeinejs/http/compress`, and `multipart()` from
`@caffeinejs/http/multipart`; the other features from `@caffeinejs/http`.

A plugin covers the routes of the scope it is registered in: the server, a router or a controller. Register it once
and tune a route with its option in `.config({ ... })` or with its decorator. A method's option replaces the one of
its controller whole, and is laid over the plugin's settings member by member.

## Compression

`compression()` compresses an answer when its `Content-Type` is compressible and its size, when known, is at least the
threshold.

1. It never compresses an answer that is already coded or says `Cache-Control: no-transform`, a 206, a 304, or the 404
   of a path no route matches.
2. A client that accepts no offered coding gets the answer uncompressed, never a 406.
3. A compressed answer keeps its `ETag` and loses `Accept-Ranges`, `Content-Digest`, `Repr-Digest` and `Content-MD5`.
4. Register `HTTPCaching` of `@caffeinejs/caching/http` before `compression()` in the same scope, or in an outer one.
   In any other order the cache sees compressed answers: under its default key it stores them only when the route's
   `vary` lists `Accept-Encoding`, and a `key` function of your own must include the coding.
5. Do not register two over one route: the first to run codes the answer.
6. Calls to `encodings(...)` add up. A call with no coding empties the list, and start-up refuses an empty list. The
   same holds for `decompression()`.

## Decompression

`decompression()` decodes a request body sent in one coding.

| Request body                                     | Answer                                                |
| ------------------------------------------------ | ----------------------------------------------------- |
| In a coding the route does not decode, or in two | 415, with the codings it decodes in `Accept-Encoding` |
| Not valid in the coding it names                 | 400                                                   |
| Larger than the route's `bodyLimit` once decoded | 413                                                   |
| Coded, on a route with `decompression: false`    | The body reaches the parser as it was sent            |

The request keeps its `Content-Encoding` and `Content-Length` headers, and `ctx.req.raw` is the request as received.

## Conditional requests

`preconditionFailed`, `notModified` and `rangeHolds` judge a request's headers against the `etag` and `lastModified`
of the current content.

| Function             | Headers                                   | Entity tags are compared |
| -------------------- | ----------------------------------------- | ------------------------ |
| `preconditionFailed` | `If-Match`, else `If-Unmodified-Since`    | Strongly                 |
| `notModified`        | `If-None-Match`, else `If-Modified-Since` | Weakly                   |
| `rangeHolds`         | `If-Range`                                | Strongly                 |

A weak tag never matches in a strong comparison: give content that clients resume or update a strong `etag`. Dates are
compared to the second.

## Cookies

1. A cookie goes out with `Path=/` and `SameSite=Lax`, and without `Secure` or `HttpOnly`, unless `parseOptions` or
   the call says otherwise.
2. With `secure: 'auto'`, a cookie set over plain HTTP goes out without `Secure`, and its `SameSite=None` becomes
   `Lax`. A `__Secure-` or `__Host-` name, or `partitioned`, is refused there with `ErrInvalidCookie`.
3. To rotate a secret, put the new one first: `.cookie(k => k.secret([current, previous]))`. The older one verifies
   until you remove it.
4. `decode` runs on the first cookie of a name. When it returns `undefined`, a later cookie of that name is not read.

## CORS

1. CORS is no access control: a request that needs no preflight runs from any origin, whatever the policy says.
   Protect a route with authentication and CSRF protection, not with `cors: false`.
2. A preflight is answered from the settings of the `OPTIONS` route it lands on, and from the plugin's when it lands
   on none. To refuse the preflights of one route, declare an `OPTIONS` route at its path with `cors: false`.
3. On a router or a controller, `cors()` serves `OPTIONS /` and `OPTIONS /*` under its path, open to anonymous
   callers. They also take the preflights of other routers under that path, unless a more specific `OPTIONS` route
   does.
4. A protected route that declares `OPTIONS` itself needs `cors()` registered before `authentication()`, in the same
   scope or an outer one: a preflight carries no credentials.
5. Of two policies over one route, the first registered decides.

## Security headers

1. `helmet()` does not overwrite a header the answer already carries.
2. Register it after a plugin whose send hook at position `'last'` changes the status or the body.
3. A route covered by two `helmet()` policies fails start-up. With `global(false)`, a policy covers only the routes
   whose `helmet` option is `true` or an object, so another one can cover the rest.
4. A route's `contentSecurityPolicy` object is laid over the plugin's directive by directive, unless it sets
   `useDefaults: false`.

For a nonce, name the directives that carry it, and write `cspNonce(ctx)` into the page:

```ts
app.use(helmet(h => h.contentSecurityPolicy({ nonceDirectives: ['script-src'] })))
```

An answer whose request took a nonce goes out with `Cache-Control: no-store` unless it sets its own. On a route whose
policy has `nonceDirectives`, `helmet()` takes that policy's header off a 304, the handler's own included, so that a
cache keeps the one stored with the page.

## Health probes

`healthProbes()` mounts the probes, and `Health(...)` sets the budgets they answer under. Each works without the
other: the budgets have defaults, and an application polled by something other than HTTP needs only `Health(...)`.

1. Registering `healthProbes()` turns the probes on. `.k8s()` limits them to a Kubernetes pod, and `.enabled(...)` or
   a configured `enabled` wins over both.
2. The checks are the `HealthIndicator` classes bound in the container, not a setting of either.
3. A `?verbose` body shows an indicator's `detail`, never its `data`.
4. In a configuration node, the key of `cacheTTL(...)` is `cacheTtl`.

## Multipart bodies

`multipart()` covers a route that takes a body, does not read it with `@Body(...)` or `.body(...)`, and declares no
body schema or one that holds `$t.File()` or `$t.Files()`. A Standard Schema body is never covered.

1. On a covered route, `ctx.req.body()` is `undefined` for a multipart body. On a route it does not cover that reads a
   parsed body, the body goes to the route's parsers, and answers 415 when none takes it.
2. Raise `bodyLimit` on an upload route: it caps the whole body, whatever `maxFileSize` allows.
3. A missing or invalid boundary answers 400, and a body over a limit 413.
4. Over a route that two `multipart()` cover, the settings of the innermost hold.
5. The names, types and file names of the parts are what the client declared. Verify the content before you trust it.

| Read it with                      | You get                            | Memory                  |
| --------------------------------- | ---------------------------------- | ----------------------- |
| `parts()`                         | Fields and files in the order sent | One field at a time     |
| `stream(name)`, `streams()`       | Files only; the fields are dropped | One field at a time     |
| `formData()`, `file()`, `files()` | Every part not yet read            | Every part not yet read |

Each reads what the ones before it left: `formData()` after a few `parts()` holds the rest, and after `formData()`
nothing is left to stream. Read a file's stream before you ask for the next part, which drops what is left of it: a
read after that fails with `ErrMultipartPartSkipped`. The file `stream(name)` returns can fail while you read it, on
`maxFileSize` or a malformed body.

## NDJSON

A row is written as a line of JSON, a string included, with the route's response schema when it declares one. Bytes go
out as they are, and an empty string or `undefined` sends nothing, so wrap a value that can be empty in an object. A
Node or web stream is read as rows. The content type stands over the route's.

## Server-sent events

1. The stream opens before the first event. A failure in the source cuts it.
2. `signal` aborts when the client left, the source ended or the server began closing. A source that never ends holds
   the server's close until its time runs out.
3. `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no` are set unless the handler set them.
4. Events are not written with the route's response schema.

## Errors

An error goes to the route's `@CatchWith`, then to its controller's `@CatchWith` and `@Catch` methods, then to the
handlers `globalHandlers(...)` enrolled. When none takes it, the application answers with an RFC 9457 problem:

| Error                                                       | Status           | `detail`                                                          |
| ----------------------------------------------------------- | ---------------- | ----------------------------------------------------------------- |
| `ErrHTTP`                                                   | Its `statusCode` | Its `message`; a `body` it carries is sent instead of the problem |
| A request body that fails its schema                        | 422              | The part of the request that failed                               |
| Path parameters, a query string or headers that fail theirs | 400              | The same                                                          |
| One with a `publicMessage`, a `code` and a `statusCode`     | Its `statusCode` | Its `publicMessage`                                               |
| One with `expose: true` and a 4xx `statusCode` or `status`  | That status      | Its `message`                                                     |
| Any other, whatever `status` or `statusCode` it carries     | 500              | Nothing of its cause                                              |

1. When a handler runs, the headers that described the failed answer's body, such as `Content-Type`, are gone, and the
   others stay. A status already set stays, unless it is a 204, a 205 or a redirect.
2. A problem goes out as `application/json`, `application/problem+json` or `text/markdown`, or in a format
   `serializer(...)` adds, by the request's `Accept`. A request that names none of them gets `application/json`, and
   so does one whose serializer throws.
3. The string a serializer returns is sent as UTF-8.
4. `exposeStacktrace()` adds nothing to a body an `ErrHTTP` carried or a `@Catch` handler returned, and logs a warning
   at start-up.
5. A validation problem lists at most `maxErrors` entries, and past that its `detail` says how many there were. The
   default validator reports only the first error of a TypeBox schema. A Zod schema reports every error of a body of up to
   500 values, counting each field and each item of a list, and stops early on a larger one. Use Zod 4.6.6 or later: with
   an earlier version, a long list of invalid items can use up the memory of the process. It can with a later one too when
   the items have rules of their own, or when the schema holds something that turns the early stop off: a `.catch()` with
   a callback, a rule with a `when`, a list of transformed items, `z.lazy` or a getter. Give such a list a maximum length
   before its other rules, as in `z.array(item).max(1000).refine(unique)`: after them, it does not help.
6. A schema from another library reports what that library does. Valibot reports every error whatever the size of the
   body, so a long list of empty objects can use up the memory of the process: call
   `v.setGlobalConfig({ abortEarly: true })` at start-up. A maximum length on the list does not help there, as Valibot
   checks the items first.
