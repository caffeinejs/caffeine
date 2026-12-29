# @caffeinejs/http-bun

The Bun server adapter for `@caffeinejs/http`. `adapter: bun()` serves the application with `Bun.serve`, as
`.server(...)` says, and listens once `run()` is called. Another runtime is refused at start-up.

```ts
import { createWebApplication } from '@caffeinejs/http'
import { bun } from '@caffeinejs/http-bun'

const app = createWebApplication({ adapter: bun() }).mount(pets)
await app.run({ port: 3000 })
```

Beside `bun`, the package exports the types of what it serves: `BunAdapter`, `BunServerSettings` (what `.server(...)`
returns under `bun()`), `BunListen` (what `run(options)` takes), `BunTLS` (its `https` section) and `BunServer` (what
`app.instance` is once `run()` has started it).

```sh
bun add -E @caffeinejs/http @caffeinejs/http-bun
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Server settings

`.server(...)` takes these sections beside the settings every server has.

| Section  | What it does                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `listen` | Where to listen: `host`, `port`, `path` (a Unix socket), `reusePort`, `ipv6Only`. `run(options)` merges over it, key by key. |
| `https`  | Serves TLS: `key` and `cert`, and optionally `ca` and `passphrase`.                                                          |
| `http2`  | `true` also serves HTTP/2 on the same port, over TLS or in cleartext. Refused on a Unix socket.                              |
| `http1`  | `false`, with `http2: true`, refuses HTTP/1.x clients. Default `true`.                                                       |

Another option in `listen` or `https` is refused. With no `host` and no `path`, the server listens on `localhost`. With
nothing set at all, it also takes a port the OS assigns. When both a `port` and a `path` are set, the `port` wins,
whichever of `listen` and `run(options)` set it.

A connection idle for 72 seconds is cut. A handler may stay silent for as long as it needs, but a streamed answer that
sends nothing for 72 seconds after its first chunk is cut: send a chunk more often than that.

## The request

`ctx.platform` is `{ name: 'fetch', runtime: [server] }` for a request the server received, with Bun's server in
`runtime`.

## License

[MIT](LICENSE)
