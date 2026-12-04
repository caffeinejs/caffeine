# @caffeinejs/vite-plugin

Two Vite plugins:

- `caffeineVite()` runs `caffeine generate modules` when a build starts, and again when the dev server sees a file added
  or removed.
- `caffeineStatic()` runs `buildStatic` from `@caffeinejs/static` on the client build's output directory once Vite has
  written it, so the server answers from the manifest it leaves. It takes `buildStatic`'s options but `root`.

Under `vite build --watch` it rewrites the manifest after each rebuild without compressed variants, which keeps
rebuilds fast; `compress: true` turns them back on.

```sh
npm install -E -D @caffeinejs/vite-plugin @caffeinejs/cli @caffeinejs/static
```

```ts
import { caffeineVite } from '@caffeinejs/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [caffeineVite()],
})
```

```ts
import { caffeineStatic } from '@caffeinejs/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [caffeineStatic({ exclude: ['assets/*.map'] })],
})
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## License

[MIT](LICENSE)
