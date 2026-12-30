# @caffeinejs/vite

Server-rendered pages with Vite for a Caffeine HTTP application. Two halves share one build folder:

- `caffeine()` is a Vite plugin. `vite build` writes the files the browser loads, compressed ahead of time, and the
  module that renders a page on the server.
- `vite()` is an application plugin. It serves those files, and `frontEnd(ctx)` hands a handler the module and the URLs
  a page needs. In development it runs Vite inside the application instead, so a saved edit shows in the open page.

```sh
npm install -E @caffeinejs/vite @caffeinejs/http @caffeinejs/static
npm install -E -D vite
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

| Import                     | What it holds                                                  |
| -------------------------- | -------------------------------------------------------------- |
| `@caffeinejs/vite`         | `vite()`, `frontEnd()`, `viteCSP()`, `ViteBuilder`, `FrontEnd` |
| `@caffeinejs/vite/plugin`  | `caffeine()`, `caffeineStatic()`                               |
| `@caffeinejs/vite/modules` | `caffeineVite()`                                               |

The application half never loads Vite in production, so `vite` is a development dependency. The package accepts Vite 8.

## Quick start

The Vite config names the script the browser runs, the module that renders on the server, and the stylesheets every page
links. Paths are relative to the folder of `vite.config.ts`:

```ts
// vite.config.ts
import { caffeine } from '@caffeinejs/vite/plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    react(),
    caffeine({ client: 'web/entry-client.tsx', server: 'web/entry-server.tsx', styles: ['web/styles.css'] }),
  ],
})
```

The application installs `vite()`:

```ts
import { CaffeineIoC, mod } from '@caffeinejs/di'
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { vite } from '@caffeinejs/vite'

import { PagesController } from './pages.controller.js'

const pages = mod({ name: 'pages', provides: () => [PagesController] })

const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ modules: [pages] }) }).use(vite())

await app.run()
```

A handler asks for the front end on each request. `server` is the module `caffeine({ server })` names, so a page is
rendered by the functions it exports:

```ts
import { HTML } from '@caffeinejs/html'
import { Controller, Get, type IContext } from '@caffeinejs/http'
import { frontEnd } from '@caffeinejs/vite'

import type * as ServerEntry from '../web/entry-server.js'

@Controller('/')
export class PagesController {
  @Get('/', p => [p.context()])
  async home(ctx: IContext) {
    const { server, scripts, styles, preloads } = await frontEnd<typeof ServerEntry>(ctx)

    return HTML(
      server.renderPage(
        { page: 'Home', props: { products: [] }, stylesheets: styles, preloads },
        { scripts, signal: ctx.signal },
      ),
    )
  }
}
```

`renderPage` is your own function. The page it renders links `styles`, `preloads` and the scripts `scripts` names.
[`examples/08-react-ssr`](../../examples/08-react-ssr) holds a complete one.

Run `vite build`, then start the application with `NODE_ENV=production`. Without `NODE_ENV=production` it runs Vite.

## What a build writes

`vite build` writes under `build.outDir`, which is `dist` unless `vite.config.ts` says otherwise:

| Path                              | What it holds                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `dist/client/`                    | The browser's files, hashed under `assets/`, and `static.manifest.json`       |
| `dist/client/.vite/caffeine.json` | The scripts, preloads and stylesheets of a page, as `frontEnd()` returns them |
| `dist/server/entry.mjs`           | The module `caffeine({ server })` names, bundled                              |

The application needs no entry names: it reads `caffeine.json`, which is never served.

## `vite()`

`vite(configure?)` takes a callback that receives a `ViteBuilder`. Every method returns the builder.

| Method              | Default                                  | What it sets                                                                      |
| ------------------- | ---------------------------------------- | --------------------------------------------------------------------------------- |
| `root(directory)`   | The working directory                    | The folder that holds `vite.config.ts`, which is Vite's root                      |
| `outDir(directory)` | `'dist'`                                 | The folder `vite build` writes, from the root: `build.outDir` in `vite.config.ts` |
| `dev(boolean)`      | `true` unless `NODE_ENV` is `production` | Whether Vite serves the front end, rather than the build                          |

```ts
vite(v => {
  v.root('/srv/shop').outDir('build').dev(false)
})
```

Install it on the application or on a listener, not on a router: the files and the hooks it adds cover the routes of the
scope it is used on.

### In production

`vite()` serves `dist/client` with `staticFiles()` and loads `dist/server/entry.mjs` once, at start-up. Start-up fails,
naming the fix, when the build is missing. A file under `assets/` is served for a year, as `immutable`, since Vite names
it after its content.

### In development

Vite listens on a port of its own, and the page loads its scripts and stylesheets from that address. Your controllers do
not go through Vite. The server module is loaded through Vite on each request, so a render uses your latest edit.

- Vite starts once the application listens, or when the first page is asked for, whichever comes first. `run()` does not
  wait for it, and a failure to start is logged and tried again by the next page. An application that only boots, as a
  test does, starts none.
- Vite closes with the application.
- After an edit to `vite.config.ts`, Vite restarts, and a page asked for in that moment gets a 503 that says to reload.
- A page already loading in that moment can fail with Vite's own error: a reload fixes it. An application closed in that
  same moment can leave Vite listening until a second Ctrl+C.
- Vite ends the process on `SIGTERM`. It installs its own handler, which can cut a request or an `onClose` hook short.
- A component's own CSS applies once the scripts run, not before.
- A `helmet()` Content-Security-Policy blocks the page's scripts, since they come from another origin: pass the policy
  through [`viteCSP()`](#vitecsp).

Start-up fails, naming the fix, when `vite.config.ts` has no `caffeine()`, when its `build.outDir` is not the folder
`outDir(...)` names, or when Vite is not installed. Production never reads `vite.config.ts`, so these are checked
in development.

## `frontEnd()`

`frontEnd<S>(ctx)` returns a `FrontEnd<S>`. It throws `ErrConfiguration` when `vite()` is not installed on the server, or when
the request was refused before `vite()` saw it. For an error page that calls it, add `vite()` before the plugins that may
refuse a request, such as `csrf()`.

| Field      | What it holds                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `server`   | The module `caffeine({ server })` names: the latest edit in development, the built file in production |
| `scripts`  | URLs of the module scripts the page runs, in order                                                    |
| `styles`   | URLs of the stylesheets the page links, in order                                                      |
| `preloads` | URLs of the scripts `scripts` import, for `<link rel="modulepreload">`. Empty in development          |

`S` is the type of the module, such as `typeof ServerEntry`. It is not checked: without it, `server` is `unknown`.

## `viteCSP()`

`viteCSP(csp, options)` takes the Content-Security-Policy meant for `helmet()` and returns it with Vite's development
server allowed. `true` stands for the default policy of `helmet()`, and `false` stays off.

```ts
import { createWebApplication, helmet } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { vite, viteCSP } from '@caffeinejs/vite'

/** `dev` is a setting of the application. */
export function buildApp(dev: boolean) {
  return createWebApplication({ adapter: node() })
    .use(helmet(h => h.contentSecurityPolicy(viteCSP({ directives: { 'img-src': ["'self'", 'https:'] } }, { dev }))))
    .use(vite(v => v.dev(dev)))
}
```

| Option   | Default                | What it sets                                                                                                                     |
| -------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `dev`    | none, it is required   | Whether Vite serves the front end. Give `v.dev(...)` the same value. `false` changes nothing                                     |
| `origin` | `'http://localhost:*'` | Where the browser reaches Vite, as a source of the policy. Set it when `vite.config.ts` moves Vite, as in `'http://127.0.0.1:*'` |

Never pass `dev: true` in production: a page could then run scripts from any port of the visitor's machine.

With `dev: true`, the policy changes in these ways:

- `script-src`, `style-src`, `font-src`, `img-src`, `media-src` and `connect-src` allow Vite's address, and so do
  `script-src-elem` and `style-src-elem` when the policy has them.
- `connect-src` also allows the socket that brings an edit to the page, and `worker-src` allows `blob:`, for the worker
  that reloads the page after a restart.
- `upgrade-insecure-requests` is left out, unless `origin` is an `https:` address: a browser would ask for Vite's files
  over HTTPS.

The sources you wrote stay. Another function that takes and returns a policy can wrap this one, or be wrapped by it.

It does not cover these cases:

- **A route's own policy.** Pass the policy of the plugin. A route whose `helmet` option rewrites one of these directives
  replaces what was added to it.
- **Styles without `'unsafe-inline'`.** Vite adds `<style>` tags to the page. When `style-src` carries a nonce or leaves
  `'unsafe-inline'` out, the page needs `<meta property="csp-nonce" nonce="…">` with the nonce of the request.
- **`'strict-dynamic'`.** A browser then ignores addresses in `script-src`, so the script tags need the nonce, as they do
  in production.
- **A socket on another host.** When `server.ws` in `vite.config.ts` moves it, add its address to `connect-src`.

## `caffeine()`

| Option   | Default | What it names                                                             |
| -------- | ------- | ------------------------------------------------------------------------- |
| `client` | none    | The script the browser runs, from Vite's root                             |
| `server` | none    | The module that renders a page on the server                              |
| `styles` | `[]`    | Stylesheets every page links. One a component imports needs no place here |

It also sets what the application relies on:

- `appType` is `'custom'`: there is no `index.html`.
- `vite build` builds the browser's files and the server module, with no flag to remember.
- `publicDir` is off unless `vite.config.ts` sets it. Otherwise a page's `/logo.png` would work once built and answer 404
  in development, where only Vite's own address has it. Import a file from a component the client entry reaches to have
  Vite emit it under `assets/`.
- `build.cssCodeSplit` is on, so a stylesheet entry works and a component's CSS reaches its page.
- A relative `base` (`''`, `./`) is refused, in development too: once built, a page at a nested path would not find its
  files.
- It includes `caffeineStatic()`, which writes the manifest and the compressed variants.

### A React application

The client entry imports `@vitejs/plugin-react/preamble` first. Without an `index.html`, Vite has no page to add it
to. Without the import, in development the page shows but never hydrates, and the console reports "@vitejs/plugin-react
can't detect preamble. Something is wrong." In a build the import is empty.

```tsx
// web/entry-client.tsx
import '@vitejs/plugin-react/preamble'
import { hydrateRoot } from 'react-dom/client'
```

## Opening the page from another device

The page's scripts come from Vite's own address, `localhost` by default, and by default Vite lets only pages served from
this machine load them. To open the page from another device or from a container, set the address a browser can reach and the
application's origin in `vite.config.ts`:

```ts
import { caffeine } from '@caffeinejs/vite/plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), caffeine({ client: 'web/entry-client.tsx', server: 'web/entry-server.tsx' })],
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    origin: 'http://192.168.1.20:5173',
    cors: { origin: 'http://192.168.1.20:9030' },
  },
})
```

`server.host` makes Vite listen on every address, `server.origin` is the address the scripts load from, and
`server.cors` allows the application's origin to load them. `server.strictPort` keeps Vite on the port `origin` names:
without it, Vite takes another port when that one is busy, and the page runs scripts from whatever holds it. Vite's
default allows any page served from this machine to read its files. With a `helmet()` policy, give
[`viteCSP()`](#vitecsp) the same address as `origin`.

## What to know

- Set Vite's `base` to the application's base path: `base: '/shop/'` for `.basePath('/shop')`. A `base` on another host,
  such as a CDN, keeps its path, so the CDN can fetch the files from the application.
- Vite's root is the folder of `vite.config.ts`. Pass it to `root(...)` when the application does not start there.
- Treat everything a build writes to `dist/client` as public: the application serves it.
- A file in `public/`, such as `robots.txt`, needs a `staticFiles()` mount of its own, with `publicDir` left off. The
  application then serves it in development too, with `mode: 'scan'`. For production, run `buildStatic` on `public/`:
  see [`@caffeinejs/static`](../../static/README.md).
- An image or another file that only server code imports is missing once built, since Vite writes it with the browser's
  files alone. Import it from a component the client entry reaches too.
- A build empties `dist/client` and `dist/server`. Compile nothing else there.
- A browser keeps everything under `assets/` for a year, so nothing there may have a fixed name, such as a file in
  `public/assets/` or an output name you set by hand.

## Other Vite plugins

`caffeine()` already includes `caffeineStatic()`. Use `caffeineStatic()` alone for a front end that has no server
module, such as a single-page application: it runs `buildStatic` from `@caffeinejs/static` on the client build's output
directory once Vite has written it, so the server answers from the manifest it leaves. It takes `buildStatic`'s options
but `root`. Under `vite build --watch` it rewrites the manifest after each rebuild without compressed variants, which
keeps rebuilds fast; `compress: true` turns them back on.

```ts
import { caffeineStatic } from '@caffeinejs/vite/plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [caffeineStatic({ exclude: ['assets/*.map'] })],
})
```

`caffeineVite()` from `@caffeinejs/vite/modules` runs `caffeine generate modules` when a build starts, and again when
the dev server sees a file added or removed. It needs `@caffeinejs/cli`, which `caffeine()` does not:

```sh
npm install -E -D @caffeinejs/cli
```

```ts
import { caffeineVite } from '@caffeinejs/vite/modules'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [caffeineVite()],
})
```

## License

[MIT](LICENSE)
