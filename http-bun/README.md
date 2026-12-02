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

Documentation: [ai/docs/http.md](https://github.com/caffeinejs/caffeine/blob/main/ai/docs/http.md).

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## License

[MIT](LICENSE)
