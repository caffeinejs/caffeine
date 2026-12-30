# Server reference

How the servers of `@caffeinejs/http` treat requests: settings, proxy trust, body parsers, guards, listeners and the
contract of a server adapter.

## Server settings

The callback given to `.server(...)` returns them. When `.server(...)` is called several times, a later callback wins
setting by setting, and an object such as `listen` is merged key by key.

- `handlerTimeout` runs from the `onRequest` hooks to the first chunk of a streamed answer.
- `pluginTimeout` limits each plugin and each `onReady` hook, 10 seconds by default. Past it, start-up fails with
  `ErrPluginTimeout`; `0` turns it off. A listener has its own. On Cloudflare Workers, an application started at module
  scope needs `0` when a plugin or an `onReady` hook waits for something: no timer can be set there.
- `constraints` adds strategies to `version` and `host`. One named `version` or `host` replaces the built-in.
- `schemaCompiler` compiles the validators of TypeBox request schemas and the serializers of every response schema. A
  Standard Schema of a request slot validates itself.

### Requests while the server closes

By default a request that arrives while the server drains answers 503 through the error handlers. With
`return503OnClosing: false` it is served, and:

- `ctx.server.waitUntil` is `undefined` for it.
- Under no adapter nothing stops requests from arriving, so overlapping ones can hold the close until the shutdown
  timeout, if one is set, forces it.
- Under `node()`, an HTTP/1.1 connection closes after its answer: a request pipelined behind it can lose its own.

Once the server has drained, it answers a plain 503 whatever the setting.

### Background work under no adapter

Under no adapter, a request handed to `app.fetch(...)` has `ctx.server.waitUntil` only when `fetchWaitUntil` returns the
host's binding. A request sent with `app.request(...)` has one without it. `fetchWaitUntil` is handed what the runtime
passed to `app.fetch` after the request, and is called on the first read of `ctx.server`:

```ts
createWebApplication().server(() => ({
  fetchWaitUntil: ([, execution]) => {
    const host = execution as { waitUntil(work: Promise<unknown>): void }
    return work => host.waitUntil(work)
  },
}))
```

## Proxy trust

`trustProxy` decides whether `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` set `ctx.req.ip`,
`ctx.req.ips`, `ctx.req.host` and `ctx.req.protocol`. The last entry of `X-Forwarded-Host` and of `X-Forwarded-Proto`
wins.

| Value                                         | Trusts                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------ |
| Unset or `false`                              | No peer                                                                              |
| `true`                                        | Any peer: safe only when clients cannot reach the server around the proxy            |
| `'loopback, 10.0.0.0/8'` or an array of these | The peers it names: an address, a CIDR range, `loopback`, `linklocal`, `uniquelocal` |

A list needs `node()` or `bun()`: under no adapter the peer's address is unknown and only a boolean is accepted. A number
of hops is refused, because it cannot tell a proxy from a client.

`ctx.req.ip` is the client's address, for a rate limit or a log:

- Without trust it is the socket's peer, as `ctx.server.remoteAddress` always is.
- With a list, `X-Forwarded-For` is read from the right, past the proxies the list names, to the first address that is
  not one of them.
- With `true` it is the last entry, the address the nearest proxy was called from, or the socket's peer when there is
  none. Behind several proxies that is another proxy: name them in a list.

The proxy must append to `X-Forwarded-For` or replace it: one that passes it on untouched lets a client choose its
address. A port is removed, and an entry that is no address, such as `unknown`, is returned as it is. The `Forwarded`
header is not read.

`ctx.req.ip` is `undefined` when the peer is unknown and no trusted header names an address: on a Unix socket a list
matches no proxy. Set `true` there only when nothing but the proxy can open the socket.

`ctx.req.ips` is the whole way, nearest first: the socket's peer, then the addresses of `X-Forwarded-For`. With a list
it ends at `ctx.req.ip`. With `true` it goes on to the entries a client can forge, so use it for a log or a trace, never
to identify the client. Without trust it is `undefined`.

## Correlation IDs

One correlation ID provider serves the application's own server and its listeners. It is called on the first read of
`ctx.req.id`, and the ID is kept for the request. With `requestIDHeader` set, a request that carries a non-empty value in
that header uses it instead.

## Body parsers

A server starts with parsers for `application/json`, `text/plain` and `application/x-www-form-urlencoded`. Add others with
`.bodyParser(type, parser)` on the application, on a listener, or on `context.server` in a plugin. A plugin used on a router
or a controller covers its routes and what is nested in it.

The `Content-Type` of a request picks its parser in this order:

1. A string added with the same parameters.
2. A string added with the same type and subtype.
3. A RegExp, the last one added first.
4. `'*'`, which also takes a body with no `Content-Type`.

A body no parser takes answers 415. A `QUERY` request without a `Content-Type` answers 400, even with a `'*'` parser.

- Types, subtypes, parameter names and `charset` values compare without case.
- A RegExp is tested against the type written as `type/subtype; name="value"`. Start it with `^`, and end it with `(;|$)`
  rather than `$` so that it still matches a type with parameters. One with neither `^` at its start nor `;?` in it is
  reported with a warning at start-up.
- A string or a RegExp added twice, in one scope or in one nested in it, fails start-up: call `removeBodyParser(...)`
  first. A parser the server starts with is replaced, and so is an earlier `'*'`.
- The parser is handed the whole body, within the route's `bodyLimit` and decoded where `decompression()` is
  used. With `{ body: 'stream' }` it is handed the stream, held to the same limit.
- A class that extends `BodyParser` is resolved from the container for each request, so its scope decides whether requests
  share an instance.
- A route that reads its body with `@Body('buffer')`, `@Body('stream')` or `.body(...)` runs no parser, and neither does a
  form `multipart()` covers.

## Guards

Guards run once the body is read, up to the route's `bodyLimit`, and before it is validated. To refuse a caller before the
body is read, use an `onRequest` hook, as `authentication()` does.

| Route                       | What `ctx.req.body()` returns in a guard                         |
| --------------------------- | ---------------------------------------------------------------- |
| Parsed body                 | The parsed body, not validated                                   |
| `'buffer'`                  | The bytes                                                        |
| `'stream'`                  | The unread stream: a guard that reads it leaves the handler none |
| A form `multipart()` covers | `undefined`                                                      |

- `Guards(...)` adds guards to every route, those of listeners included, in the order given and ahead of those of
  `router.guards(...)` and `@UseGuards(...)`. It binds no class, and `@UseGuards(...)` works without it.
- A guard class listed more than once for a route runs once, at its first position.
- A guard function given to `Guards(...)` is handed no dependencies.
- Return `{ ok: false, reason }` to deny with 403 and a reason, or throw another `ErrHTTP` for another status.

## Listeners

A listener is a second server of the application, with its own settings, plugins and routes. It starts after the
application's own server and closes after it.

```ts
createWebApplication({ config, adapter: node() }).listener('admin', (l, { config }) =>
  l
    .server(() => ({ listen: config.app.admin }))
    .use(authentication())
    .mount(new Router('/jobs').get('/', () => listJobs())),
)
```

- What the application adds to its own server does not reach a listener: plugins, `on…` hooks, body parsers, the base path
  and server callbacks. A route that needs authentication there needs `use(authentication())` on the listener.
- The plugins and guards of a router or a controller go with it. A router mounted on both servers is served on both.
- `app.routeGroups` lists its routes with `boundTo` set to its name.
- Its callback runs at start-up, once the container is ready.

A feature adds one from its configure step. A `listen` section needs an adapter that listens: under none, start-up refuses
it.

```ts
protected configure(kit: FeatureConfigureKit<C>): void {
  listenersOf<C, NodeServerSettings>(kit).add('probes', l =>
    l.server(() => ({ listen: { port: 9090 } })).use(healthProbes()),
  )
}
```

## Server adapters

An adapter reads a runtime's requests and answers them through a `ServerPlatform`, from `@caffeinejs/http/platform`.

| Member            | Contract                                                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readBody`        | Called once `bodyConsumed` and the declared length were checked. A length that does not match rejects with `ErrHTTPBadRequest`.                                                           |
| `refuseBody`      | Called when a body declares more than its limit. Without `requestBodyLimited`, also when the route cancels its read of the body or the read is refused.                                   |
| `closeConnection` | Called as a request arrives, for each one that does once the close has begun.                                                                                                             |
| `holdBodyTo`      | Called as the answer is handed over.                                                                                                                                                      |
| `respond`         | A header with several values goes out as one field line per value. A `Blob` is handed over as the handler returned it. After it throws, it is called again with the answer to that error. |
| `SendHooks.sent`  | Call it at once for a whole body, and when the stream ends for a streamed one.                                                                                                            |
