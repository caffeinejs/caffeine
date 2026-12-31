# @caffeinejs/http-node

The Node server adapter for `@caffeinejs/http`. `adapter: node()` serves the application on a node:http, node:https
or node:http2 server, as `.server(...)` says, and listens once `run()` is called.

```ts
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'

const app = createWebApplication({ adapter: node() }).mount(pets)
await app.run({ port: 3000 })
```

Beside `node`, the package exports `hijack` and its error `ErrHijackTooLate` ([Handing over the
response](#handing-over-the-response)), and the types of what it serves: `NodeAdapter`, `NodeServerSettings` (what
`.server(...)` returns under `node()`), `NodeHTTPServer` (what `app.instance` is) and `NodeResponse`.

```sh
npm install -E @caffeinejs/http @caffeinejs/http-node
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Server settings

`.server(...)` takes these sections beside the settings every server has.

| Section  | What it does                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------ |
| `listen` | Where to listen, as node:net's options. `run(options)` merges over it, key by key.                                       |
| `http`   | node:http's options, for an HTTP/1.1 or HTTPS server. `keepAliveTimeout` defaults to 72 seconds. Refused beside `http2`. |
| `https`  | Serves TLS, with node:https's options.                                                                                   |
| `http2`  | Serves HTTP/2, in cleartext unless `https` is set: `true`, or node:http2's options. `allowHTTP1` needs `https`.          |

With no `host` and no `path`, the server listens on `localhost`. With nothing set at all, it also takes a port the OS
assigns. When both a `port` and a `path` are set, the `port` wins, whichever of `listen` and `run(options)` set it.

An HTTP/2 session idle for 72 seconds is closed.

## The request

`ctx.platform` is `{ name: 'node', incoming, outgoing }` for a request the server received. A request sent with
`app.request()` has no Node request or response, and its `ctx.platform.name` is `'fetch'`, so check the name first:

```ts
if (ctx.platform.name === 'node') {
  const { httpVersion } = ctx.platform.incoming
}
```

The URL of `ctx.req.raw` follows the connection and the `Host` header. Behind a proxy, read `ctx.req.host` and
`ctx.req.protocol`, which follow `trustProxy`.

## Handing over the response

A library written for Node's `(req, res)` answers the request by itself. `hijack(ctx)` returns the request and response to
hand it, and the application then sends nothing:

```ts
import type { IncomingMessage, ServerResponse } from 'node:http'

import { hijack } from '@caffeinejs/http-node'

router.post('/mcp', async ctx => {
  const { incoming, outgoing } = hijack(ctx)
  await transport.handleRequest(incoming as IncomingMessage, outgoing as ServerResponse, ctx.req.body())
})
```

The casts are for a library that takes HTTP/1.1 alone: the type of both also covers HTTP/2.

- **The library must end the response.** One it leaves open stays open until the client leaves or the server closes, and the
  timeout of the route no longer applies.
- Call it in a handler, an error handler or a hook. The hooks and the handler that are left do not run, and what the handler
  returns is dropped. `onResponse` or `onRequestAborted`, and then `onRequestEnd`, run once the response is over.
- An `onRequest` hook runs before the guards, so a library handed the response there answers callers no guard has checked.
- The status set so far with `ctx.status(...)` is kept. `ctx.statusCode` is then the status the library writes.
- A request the application has already answered, as with the 503 of its timeout, throws `ErrHijackTooLate`. So does a second
  call.
- Middleware that either answers or passes the request on may run first, on `ctx.platform`. Call `hijack(ctx)` once it has
  answered.
- A request sent with `app.request()` has no response to hand over, and throws `ErrConfiguration`: test such a route at the
  address `app.run()` gives.

What the application does as it sends an answer does not happen:

- No header set with `ctx.header(...)`, no cookie, and no header of `cors()`, `helmet()`, `compress()` or the HTTP cache is
  sent, `Cache-Control: no-store` included. Nor is the `Vary` of a route that a header selects, such as its version, without
  which a shared cache can answer with another version. Set those the client needs on `outgoing`, before the library writes.
- A route that invalidates the HTTP cache evicts nothing. Call `HTTPCacheStore.evictByTag` in the handler.
- `ctx.server.waitUntil(...)` throws after the call. Register the work before it.

The body of the request is read before the handler, so hand the library `ctx.req.body()` when it takes a parsed body. One
that reads the request by itself needs it unread: give the route `.body('stream')`, or call `hijack` in an `onRequest` hook.
Read `incoming` then, not `ctx.req.body()`.

`bodyLimit` does not count what is read from `incoming`. On a `.body('stream')` route a request whose `Content-Length` is
over it is still refused before the handler. An `onRequest` hook runs before that check, so the library limits the body
itself.

## License

[MIT](LICENSE)
