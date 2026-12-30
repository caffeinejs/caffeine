# Routing reference

Routes of `@caffeinejs/http`: paths, routers, options, constraints, arguments, validation, hooks and downloads.

## Paths

| In a route path | Matches                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `:name`         | A value within one segment. The name ends at `(`, `-`, `.` or `/`, so text can follow it: `/files/:name.json`            |
| `:name(regex)`  | A value that `regex` matches: `/at/:hour(^\d{2})h`                                                                       |
| `/:name?`       | An optional last segment: `/pets/:id?` matches `/pets` too. The segment starts with its parameter and holds no `(regex)` |
| `::`            | A literal `:`                                                                                                            |
| `*`             | The rest of the path, at its end only. `ctx.req.param()` gives it under `*`                                              |

- The path of a router, a group, a controller, a prefix or a mount holds literal segments only.
- Paths compare with their case. A trailing `/` makes no other route, and a `%2F` in a request never separates two segments.
- A `GET` route also answers `HEAD`, unless another route has `HEAD` at that path under the same constraints.
- `.query(path)` serves the QUERY method. Documenting it needs `.version('3.2.0')` on `@caffeinejs/openapi`.
- `container.get(RouteRegistry).servers` lists every route once the application has bootstrapped, and throws
  `ErrApplicationNotReady` before.

## Routers

What a router sets covers its routes and the routers nested in it. How it combines with what a nested router or a route sets:

| Set with                                        | On both levels                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `authorize({ roles })`, `authorize({ policy })` | Both are required                                                                                       |
| `authorize({ schemes })`                        | The inner schemes replace the outer ones                                                                |
| `authorize({ allowAnonymous: true })`           | On the inner level, it opens it. On the outer one, it opens what declares no authorization              |
| `guards`, `vars`, `on…` hooks                   | The outer ones run first                                                                                |
| `header`                                        | Both are sent. The inner value replaces the outer one of the same name                                  |
| `inject`                                        | Both are handed over. The inner dependency replaces the outer one of the same name                      |
| `bodyLimit`, `timeout`, `consumes`, `produces`  | The inner value replaces the outer one                                                                  |
| `config`                                        | The inner key replaces the outer key, whole. Two `Map` values merge by key                              |
| `detail`, router in router                      | The inner field replaces the outer one. A route does not inherit the detail of its router               |
| `catchBy`, router in router                     | The inner handlers replace the outer ones. The handlers of a route are asked before those of its router |

- `inject(...)` covers the routes and groups written after it. A mounted router gets every dependency, wherever `mount` is
  written.
- Each `.handler(fn)` returns the same router, typed with one more route. `mount(list, add)` mounts that router once. To
  mount several of them beneath a path, blend them first: `mount('/v1', blend(list, add))`.
- A route opened on the result of `blend(...)` is beside the blended routers: their guards, hooks and `.vars(...)` functions
  do not run for it.
- A route without a name gets one from its method and path, as `get_pets_id`. Two routes of one group with the same name fail
  start-up.
- The hooks of a plugin added with `router.use(...)` run before those of the router's own `on…` methods, whatever order the
  calls are written in.

### Route options

`.config(...)` on a router or a route and `@RouteOptions(...)` on a controller or a method set what plugins read with
`ctx.options`.

- Within one level, inputs apply in the order written: plain objects merge member by member, arrays are joined, `Map` and `Set`
  values are united, and anything else is replaced. Of two decorators on one method, the one written first wins.
- A function sees the options of its own level only. One that throws or returns a promise fails start-up, and so does a
  `detail(...)` function.
- A plugin declares its field with `declare module '@caffeinejs/http'`. The file needs an `import` or an `export`, or its block
  replaces the package's types.

### Values on `ctx.vars`

- A `.vars(...)` function runs once per request, after the body is read and before the guards. It reads what the functions
  before it added.
- To end the request, throw or return the context: `ctx.notFound()` answers with a problem, and `ctx.status(404)` with that
  status and no body.
- With services, as `.vars({ tenants: Tenants }, fn)`, the function is handed those only. Without, it is handed what
  `inject(...)` declared before it.
- Only `onBeforeValidation` and `onBeforeHandler` hooks of the router and its routes can rely on the values. The other hooks
  also run for a request the function did not run for, and read them as possibly `undefined`.
- `.vars<{ tenant?: Tenant }>()` declares an entry that something else writes. Keep it optional when what writes it does not
  cover every route.

## Constraints and versions

A constraint selects a route by more than its method and path. `version('1.0.0')` and `constraint(name, value)` go to
`.config(...)`, and `@Version` and `@Constraint` to a controller or a method.

```ts
const flavor: ConstraintStrategy = {
  name: 'flavor',
  mustMatchWhenDerived: true,
  storage: () => {
    const stores = new Map<string, unknown>()
    return { get: value => stores.get(value) ?? null, set: (value, store) => void stores.set(value, store) }
  },
  deriveConstraint: req => req.header('x-flavor'),
}

app.server(() => ({ constraints: [flavor] }))

new Router('/dishes')
  .get('/')
  .config(constraint('flavor', 'spicy', { header: 'X-Flavor' }))
  .handler(() => 'spicy')
```

- `header` is what puts the request header in `Vary`, on every answer of that server. Without it, a cache can serve one client
  the answer of another. `version` sets `Accept-Version` by itself.
- `Vary` gets it after the `onSend` hooks, so none of them reads it there.
- `Accept-Version` takes a full version, or one with an `x`: `1.2.0`, `1.2.x` or `1.x`. `1` and `^1.2.0` match nothing. `1.2.x`
  selects the highest patch. `1.x` selects the highest minor version, and among its patches the one registered last.
- A request the constraints match to no route answers 404.
- Once a route of a server has a version, a request with `Accept-Version` no longer matches the routes without one.
- A route keeps the constraints of its router and replaces the one of the same name. `.config({ constraints: null })` drops
  those of the routers.

## Handler arguments

`p.map(pick, fn)` derives an argument from another pick. A claim of the principal, for one:

```ts
@Args(p => [p.map(p.user(), (user: Principal) => user.findFirst('sub')?.value)])
```

`p.user()` gives what `authentication()` set: use the plugin on the server or the router that serves the route.

## Validation

| Slot                    | A key the `$t` schema does not declare                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `body`                  | Dropped at the top level of a `$t.Object`, not refused. Kept in a nested object, and in a body that is another type, such as `$t.Intersect` |
| `params`, `querystring` | Kept                                                                                                                                        |
| `headers`               | Kept. Names match in any case                                                                                                               |

- `additionalProperties` written on a schema wins over the table. Write `additionalProperties: false` on a nested object whose
  undeclared keys must not reach the handler.
- Text is converted to the declared type, defaults are filled, and a codec such as `$t.Duration()` gives the handler the decoded
  value.
- A Standard Schema is validated by its own library, and none of the above applies to it.
- A body declared with `$t.File()` documents an upload and is not validated.
- The formats of `ajv-formats` are known. Add another with `registerFormat` from `@caffeinejs/application/schema`.

### Responses

- The schema of an answer is that of its exact status, then of its class (`'2xx'`, `'4xx'`, …), then of `'default'`. An answer
  whose status has no schema is written whole, with every property it holds.
- A schema writes values sent as JSON. A string, bytes and a stream go out as they are.
- A property an object schema does not declare is left out, in nested objects too, unless `additionalProperties` allows it.
- The value is written, not validated. One without a property the schema requires answers 500.
- A Standard Schema must convert to JSON Schema. One whose library does not implement the conversion fails start-up with
  `ErrConfiguration`.
- An entry with `content` picks the schema by the `Content-Type` of the answer, without its parameters, and then by `'*/*'`.
  `'text/*'` matches nothing. When none is listed for a value sent as JSON and `content` has a schema, the answer is a 500 with
  `ErrInvalidPayloadType`.
- `headers` of an entry are documentation: they are not checked.

### Raw bodies

| `.body(mode)` | A body over `bodyLimit`                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `'buffer'`    | Answers 413 before the handler runs                                                                                   |
| `'stream'`    | Answers 413 before the handler runs when `Content-Length` says so. Otherwise the stream fails with a 413 at the limit |

The bytes are a `Buffer` for a request a socket brought to `node()`, and a `Uint8Array` otherwise. The body is `undefined` for a
request with neither a body nor a `Content-Type`, except that a `QUERY` request without a `Content-Type` answers 400.

## Request hooks

In the order a request meets them:

| Hook                    | Runs                                                        | May return                                            |
| ----------------------- | ----------------------------------------------------------- | ----------------------------------------------------- |
| `onRequest`             | Once the request is routed, before the body is read         | A function that runs the rest of the request          |
| `onBeforeValidation`    | Once the body is read                                       | The body to validate                                  |
| `onBeforeHandler`       | Once the request is validated                               | Nothing                                               |
| `onBeforeSerialization` | Before a value is written as JSON                           | The value to write                                    |
| `onSend`                | Before the answer goes out                                  | The body to send: text, bytes, a web stream or `null` |
| `onResponse`            | Once the answer has left whole                              | Nothing                                               |
| `onError`               | When the request fails, before the error handlers           | Nothing                                               |
| `onRequestAborted`      | In place of `onResponse`, when the request ends before that | Nothing                                               |
| `onRequestEnd`          | Last                                                        | Nothing                                               |

- **No guard has run at `onRequest`.** The guards run at `onBeforeValidation`: after the hooks of the server and of plugins,
  before those of the router, the controller and the route.
- A hook of the first three points answers with `ctx.body(...)` or fails by throwing. The hooks after it, up to the handler,
  then do not run.
- A controller's hook method runs only for a request that reached the controller, so not for one an earlier hook answered.
- In `onRequestAborted`, `ctx.signal.reason` tells an answer that failed from a client that left.

### Running a request inside a function

`wrap` returns the function a request runs inside, as `AsyncLocalStorage` needs:

```ts
app.wrap(ctx => next => tenancy.run(ctx.req.header('x-tenant'), next))
```

The function is called once. `next` runs the request, and its promise settles once the last hook has run:

```ts
app.wrap(ctx => async next => {
  const start = performance.now()
  await next()
  record(ctx.route?.url, performance.now() - start)
})
```

An `onRequest` hook may return one too, at once or from a promise. It covers what follows that hook:

```ts
app.onRequest(async ctx => {
  const tenant = await tenants.find(ctx.req.header('x-tenant'))
  return next => tenancy.run(tenant, next)
})
```

- All the server runs for the request is inside: hooks, guards, the handler, the error handlers, the answer to a timeout, the
  reads of a generator and the trailers.
- Return the promise of `next`, or one that waits for it. It never rejects.
- The function may wait before it calls `next`: the timeout of the route covers that wait. Or it answers with
  `ctx.body(...)`, and does not call `next`. A request it does neither for fails with `ErrConfiguration`.
- When the function throws, the error handlers answer. Once the request is answered, what it throws is logged.
- The first `wrap` added is the outermost, and those of the server are around those of a router.
- Two kinds of code run outside: what another request calls, such as `ctx.notFound()` in the listener of an event, and the
  `pull` of a `ReadableStream` the application built.
- A variable set before `next` holds only until the request first waits. Enter an `AsyncLocalStorage`, or use `ctx.vars`.

### Replacing the body

- `onBeforeValidation` is handed the bytes or the stream on a route that reads its body raw. For a form `multipart()` covers it
  is handed `undefined`, and what it returns is not used.
- `onBeforeSerialization` does not run for text, bytes, a `Blob`, a stream, a `Response`, a row of a generator, or the default
  problem of an error. It may write the status and headers, and the response schema of that status then writes the value.
- The type a client reads from the router does not follow what `onBeforeSerialization` returns.
- An `onSend` hook that replaces the body drops `Content-Length`. When it answers with a stream of a known length, it sets the
  header in the same call.
- An `onSend` hook that answers with another stream, or that locked the one it was handed, cancels or reads the one it was
  handed.
- When an `onSend` hook throws, the error handlers answer and the `onSend` hooks run again over that answer.

## Server hooks

| Hook            | Runs                                                                      | When it fails                                |
| --------------- | ------------------------------------------------------------------------- | -------------------------------------------- |
| `onRoute`       | For each route, after the plugins have run. Synchronous                   | Start-up fails                               |
| `onReady`       | Once the server is built, before it serves a request                      | Start-up fails                               |
| `onListen`      | In the background once every server listens: `run()` does not wait for it | Logged                                       |
| `wrap`          | For each request as soon as its context exists                            | The error handlers answer                    |
| `onBeforeClose` | Once the server begins to close, with requests still in flight            | The next hooks run, and `close()` reports it |
| `onClose`       | Once every request in flight has been answered                            | The next hooks run, and `close()` reports it |

- An `onReady` hook that takes longer than `pluginTimeout` fails start-up.
- `onClose` hooks run in reverse: the last one added runs first, a router's before the server's, and those of a plugin used
  through `context.server.use(...)` before those of the plugin that used it. The other server hooks run in the order written.
- `onListen` does not run on a server that never listens, such as one under no adapter. `close()` does not wait for it: a hook
  that opens something awaits it in `onClose`.
- `wrap` returns the function the request [runs inside](#running-a-request-inside-a-function). It is called in the context the
  request arrived in, such as the span of an instrumentation.

### Changing a route at start-up

An `onRoute` hook writes the fields of the route it is handed, and adds hooks to it with `route.onRequest(...)` and the others:

- A hook sees what the `onRoute` hooks before it wrote. Register one that rewrites routes before the plugins that read them.
- The route keeps the constraints it declared, whatever is written to `options.constraints`.
- A hook it adds runs after the other hooks of that point. `{ position: 'last' }` puts it after those added without a position,
  and `{ position: 'first' }`, for `onSend` only, before every other.
- `kit.server.mount(...)` registers routers at once, under the place of the route. A router that uses a plugin is refused.
- `route.trace` wraps each hook and guard of the route. It is handed the point, or `'guard'`, and the name of the function, the
  method or the guard.

A feature whose plugin has to cover the routes that ask for it binds a `RouteRequirement` under `kRouteRequirements`. A route its
`unmet(route)` finds then fails start-up with `ErrRouteRequirementUnmet`.

## Downloads

`Attachment(body, options)` answers a `GET` in place of a 200 as its headers ask:

| Request                                                                                                    | Answer                                            |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `If-Match` that does not hold, or `If-Unmodified-Since` that does not, sent without `If-Match`             | 412, thrown as `ErrHTTPPreconditionFailed`        |
| `If-None-Match` of a client that has the content, or its `If-Modified-Since`, sent without `If-None-Match` | 304                                               |
| Ranges of which one starts inside the body                                                                 | 206 with that range                               |
| Ranges of which several start inside the body                                                              | 206 as `multipart/byteranges`, in the order asked |
| Ranges that all start past the end                                                                         | 416                                               |
| A malformed range, more than 100, or ranges that add up to more than the body                              | 200 with the whole body                           |
| A range under an `If-Range` that does not match                                                            | 200 with the whole body                           |

- A stream, and a `Blob` past 4 GiB, are sent whole. So is a body with a `Content-Encoding` when several ranges are asked for.
- `HEAD` gets the 412 and the 304 too, and no range. Any other method, and an answer with another status, sends the whole body.
- `If-Range` with a date holds only with `lastModifiedStrong: true`: set it when the content cannot change twice within one
  second.

## Custom matcher

`.server(() => ({ matcher }))` takes a `RouteMatcherFactory`. The matcher it returns:

- reads route paths in the syntax above, which `parseRoutePattern` splits, and throws `ErrConfiguration` for one it cannot
  register and `ErrRouteConflict` for one that is taken under the same constraints;
- gets the path of a request without its query, with every escape decoded but those of `#`, `$`, `&`, `+`, `,`, `/`, `:`, `;`,
  `=`, `?`, `@` and `%`. It compares the path as given, and decodes the value of a parameter once, for its whole segment;
- implements `version`, from `Accept-Version`, and `host`, unless a strategy of that name replaces it.
