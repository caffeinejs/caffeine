# Application reference

What `createWebApplication()` builds and how it runs, its plugins, the context of a request, what a handler may answer
with, and how declarations on a controller and its methods combine.

```ts
import { authentication, Authentication, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'

const app = createWebApplication({ config, adapter: node() })
  .install(Authentication((auth, { config }) => auth.addJWTBearer(b => b.secret(config.app.jwtSecret))))
  .use(authentication())
  .mount(pets)

const { address } = await app.run({ port: 3000 })
```

`config` is an application configuration and `pets` a router. The adapter's type comes from the `adapter` option. A call
that names only the configuration type, `createWebApplication<AppConfig>(...)`, loses it: `app.instance` is then
`unknown`, and a `.server(...)` callback may return the settings of any adapter.

## Running

| Way                            | Opens a socket                 | Starts features such as Kafka |
| ------------------------------ | ------------------------------ | ----------------------------- |
| `run()` under `node()`/`bun()` | Yes, and one for each listener | Yes                           |
| `run()` under no adapter       | No                             | Yes                           |
| `runHosted()`                  | No                             | Yes                           |
| `bootstrap()`                  | No                             | No                            |

Under no adapter the runtime is handed `app.fetch`, and each listener is served with
`app.listeners.get(name).fetch`:

```ts
const app = createWebApplication().mount(pets)
await app.run()

export default { fetch: app.fetch }
```

`runHosted()` is for a host that serves `app.instance` itself, such as Watt. A host that cannot serve it calls
`app.close()`, because the features already run. `bun()` has no server before it listens, so `runHosted()` refuses it:
leave the adapter out and hand over `app.fetch`.

```ts
export async function create() {
  await app.runHosted()
  return app.instance
}
```

### Requests without a socket

`app.request(...)`, and `request(...)` of each listener, answer a request in process, listening or not:

- A path names a route on `http://localhost`: `app.request('/pets')`.
- The route sees the scheme `http` and the peer `127.0.0.1`, whatever the URL says. Under a `trustProxy` that trusts
  loopback, the `X-Forwarded-*` headers of the request are believed: strip them from one a client sent.
- `ctx.platform.name` is `'fetch'` under every adapter, `node()` included.
- A redirect is not followed and a compressed body is not decoded.
- Aborting the request's signal rejects the call or fails the streamed body being read. `app.close()` does not wait for
  such a body.
- `request` takes `RequestInit` as its second argument. A runtime that passes one of its own needs a wrapper:
  `Bun.serve({ fetch: request => app.request(request) })`.

## Plugins

A plugin is a function run at start-up, once for each place it is used at. Where it is used decides what
`context.server` covers:

| Used with                                                | Covers                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------- |
| `app.use(...)`, or `l.use(...)` in a listener's callback | Every request to that server                                        |
| `router.use(...)`                                        | The router's routes, on each server and at each place it is mounted |
| `@Use(...)`                                              | The controller's routes                                             |

A container key takes the place of a plugin, typed with the application's configuration:

```ts
const kAuditPlugin = token<HTTPPlugin<AppConfig>>('audit')

app.use(kAuditPlugin)
```

- The hooks a plugin adds run in the order the plugins and the `on…` calls are written.
- A feature is not a plugin. Install it with `.install(...)`, and check for it in a plugin with
  `context.hasFeature(name)`.
- `context.server` adds and mounts only while the plugin runs. In an `onRoute` hook, mount with the `server` the hook is
  handed.
- A router mounted by a plugin is not in `app.routeGroups`. A generated OpenAPI document lists its routes unless the router
  is marked `detail({ internal: true })`.

## Base path

`.basePath('/api')` serves the application behind a proxy that forwards the prefix with the request. Routes, health probes
and fallback-policy exceptions stay declared as if served from the root.

| For a request to `/api/pets?x=1` | Value       |
| -------------------------------- | ----------- |
| `ctx.req.path`                   | `/pets`     |
| `ctx.req.url`                    | `/pets?x=1` |
| `ctx.req.basePath`               | `/api`      |

- A request without the base is routed as it is, and its `ctx.req.basePath` is `''`.
- The base is compared as sent, with its case and its percent-encoding.
- A listener has no base path.
- `ctx.redirect('~/done')` puts the base back. A link in a page needs `ctx.req.basePath + '/done'`.

## Correlation ID source

`.correlationID(...)` takes a function, a `CorrelationIDProvider`, or the container key of one. A class used as a key must
extend `CorrelationIDProvider`: any other class is called as a function. A provider is synchronous and never reads
`ctx.req.id`, which would call it again.

```ts
app.correlationID(ctx => ctx.req.header('traceparent')?.split('-')[1] ?? crypto.randomUUID())
```

## Context

- `ctx.vars` inherits nothing but `get` and `set`: test for an entry with `Object.hasOwn(ctx.vars, 'tenant')`. The file that
  augments `ContextVariableMap` needs an `import` or an `export`, or its block replaces the package's types.
- Inside a request, `IContext` can be injected. In a request scope that serves no HTTP request, it is `undefined`.
- `storage.getStore()?.get(server.contextKey)`, with the container's `ContextStorage`, gives a plugin the context of the
  request that started the running code. It still does after the answer has gone, while a task registered with
  `ctx.server.waitUntil(...)` runs. Request-scoped services do not last that long: their scope ends with the response.
- Cookies set with `ctx.cookie(...)` appear in `ctx.getHeaders()` from the first `onSend` hook on.
- A callback that keeps running after a handler timeout checks `ctx.expired` before it writes to the response.
- The type of `ctx.config` comes from `.configType<C>()` on the router.

### Reading the raw request

`ctx.req.raw` is a web `Request`. The route's `bodyLimit` holds its body only for a request a socket brought to `node()`:
elsewhere only a limit of the runtime's own does. After the route has read a body whole, reading it from `raw` fails. Under
`node()` it fails with `ErrRequestBodyConsumed`, and `bodyUsed` is `false` until that attempt.

### Trailers

`ctx.trailer(name, value)` sends a field after the body:

```ts
ctx.trailer('x-body-kind', body => (body === null ? 'stream' : typeof body === 'string' ? 'text' : 'bytes'))
```

- `node()` sends trailers over HTTP/1.1 and HTTP/2. `bun()`, a fetch runtime and `app.request()` accept the call and send
  nothing.
- No trailer follows an answer to a `HEAD`, a 204, a 304, or a 205 over HTTP/2.
- `value` is handed the body as it went out, coded when `compression()` coded it, or `null` for a stream or no body.
- A `value` that throws, rejects or gives no valid field value is dropped, and logged at debug level.
- Set it before the answer is sent: a later call changes nothing.

## Answers

What a handler, a `Responder` or an error handler returns, and what `ctx.body(...)` takes:

| Value                       | Sent as                                                             | `Content-Type` when none is set             |
| --------------------------- | ------------------------------------------------------------------- | ------------------------------------------- |
| Object or array             | JSON                                                                | JSON                                        |
| `Blob`, `File`              | Its bytes, with a `Content-Length`                                  | Its own type, or `application/octet-stream` |
| `ArrayBuffer`, typed array  | Its bytes                                                           | `application/octet-stream`                  |
| Node or web stream          | Its bytes, as it produces them                                      | `application/octet-stream`                  |
| `Response`                  | Its status, headers and body                                        | Its own type, or `application/octet-stream` |
| Async iterable or generator | One body, chunk by chunk: text and bytes as they are, or JSON lines | From the first chunk                        |

- A body that fails before its first chunk is answered as an error. After it, the body is cut.
- For an iterable, a JSON type set by the route or the handler makes each chunk a line of JSON. With no type set, the first
  chunk decides: `text/plain; charset=utf-8`, `application/octet-stream` or `application/x-ndjson`. `NDJSON(rows)` always
  sends JSON lines.
- A generator whose body is not sent to its end is stopped at its next `yield`: release what it holds in a `finally`.
- An uploaded `File` goes out under the type its client claimed. Answer one with `Attachment(...)`, or set its type.
- `ctx.body(...)` refuses a promise and a `Responder`: return them from the handler.

## Decorators

How a declaration on a controller combines with one on its method:

| Decorator                 | On both                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `@Authorize`, `@Roles`    | Both are required: every policy and every list of roles. Any one role of a list satisfies it.     |
| `@Authorize({ schemes })` | The method's schemes replace the controller's. Two declarations on one target pool theirs.        |
| `@AllowAnonymous`         | On the method, it opens the method. On the controller, it opens the methods that require nothing. |
| `@UseGuards`, hooks       | The controller's run first, then the method's.                                                    |
| `@BodyLimit`, `@Timeout`  | The method's replaces the controller's.                                                           |
| `@CORS`                   | The method's replaces the controller's.                                                           |

- `@AllowAnonymous` beside `@Authorize` or `@Roles` on one target opens it to anyone.
- An error is offered to the `@CatchWith` handlers of the method, then to those of the controller, then to the controller's
  `@Catch` methods, and last to the global handlers.
- `@Body(...)` gives the handler `undefined` for a request with neither a body nor a `Content-Type`. Its bytes are a
  `Buffer` for a request a socket brought to `node()`, and a `Uint8Array` otherwise.
- A controller method under `@OnRequest()` that returns a function to run the request in declares `RequestWrapper` as its
  return type: the decorator does not check it.
- `@CORS(...)` sets a preflight only where it covers the `OPTIONS` route the preflight lands on.
