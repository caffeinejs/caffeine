# @caffeinejs/http

HTTP for CaffeineJS applications, on a web-standards engine: controllers, routes, validation and errors. One
application, `createWebApplication()` from `@caffeinejs/http`, runs on a runtime through a server adapter:
`adapter: node()` from `@caffeinejs/http-node` listens on a node:http, node:https or node:http2 server,
`adapter: bun()` from `@caffeinejs/http-bun` listens with `Bun.serve`, and with no adapter the application answers
`app.fetch` on Deno and workers.

```ts
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'

const app = createWebApplication({ adapter: node() }).mount(pets)
await app.run({ port: 3000 })
```

```sh
npm install -E @caffeinejs/http @caffeinejs/http-node
```

On Bun, the same application takes `bun()` in place of `node()`:

```ts
import { bun } from '@caffeinejs/http-bun'

const app = createWebApplication({ adapter: bun() }).mount(pets)
```

```sh
bun add -E @caffeinejs/http @caffeinejs/http-bun
```

Documentation:

- [Application](https://github.com/caffeinejs/caffeine/blob/main/http/docs/application.md): running, plugins, the context, answers and decorators.
- [Routing](https://github.com/caffeinejs/caffeine/blob/main/http/docs/routing.md): paths, constraints, parameters, validation and hooks.
- [Server](https://github.com/caffeinejs/caffeine/blob/main/http/docs/server.md): settings, proxy trust, body parsers, guards and listeners.
- [Security](https://github.com/caffeinejs/caffeine/blob/main/http/docs/security.md): authentication, authorization and cross-origin protection.
- [Sign-in](https://github.com/caffeinejs/caffeine/blob/main/http/docs/sign-in.md): cookie sessions, OAuth 2.0, OpenID Connect and refresh tokens.
- [Features](https://github.com/caffeinejs/caffeine/blob/main/http/docs/features.md): compression, cookies, CORS, health probes, multipart, server-sent events and errors.

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## License

[MIT](LICENSE)
