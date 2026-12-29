# @caffeinejs/http-node

The Node server adapter for `@caffeinejs/http`. `adapter: node()` serves the application on a node:http, node:https
or node:http2 server, as `.server(...)` says, and listens once `run()` is called.

```ts
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'

const app = createWebApplication({ adapter: node() }).mount(pets)
await app.run({ port: 3000 })
```

Beside `node`, the package exports the types of what it serves: `NodeAdapter`, `NodeServerSettings` (what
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

## License

[MIT](LICENSE)
