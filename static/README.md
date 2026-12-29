# @caffeinejs/static

Static file serving for a CaffeineJS HTTP application, a single-page application included. It serves the directory a
front-end build produced, from a manifest written at build time (`static.manifest.json`) that lists every file and its
`br`, `gzip` and `zstd` variants. Every header is computed at start-up, so a request reads no file system metadata.

```sh
npm install -E @caffeinejs/static
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

| Import                     | What it holds                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| `@caffeinejs/static`       | `staticFiles()`, `sendFile`, `assetURL`, `assetIntegrity`, `isDocumentRequest`, the `Err*` classes |
| `@caffeinejs/static/build` | `buildStatic`, `verifyStatic`, `ErrStaticBuild`                                                    |

## Quick start

Build the front end's output directory once the front end has written it:

```ts
import { buildStatic } from '@caffeinejs/static/build'

await buildStatic({ root: 'web/dist' })
```

Or from a shell, with `@caffeinejs/cli` installed:

```sh
caffeine static build --root web/dist
```

Then serve that directory:

```ts
import { createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { staticFiles } from '@caffeinejs/static'

const app = createWebApplication({ adapter: node() }).use(staticFiles(s => s.serve('web/dist')))

await app.run()
```

Start-up fails, naming the file and the fix, when the manifest is missing, or when a file it lists is missing, is not a
regular file, or has another size.

## Build

`buildStatic(options)` writes `static.manifest.json` at the root of the directory and the compressed variants in a
`.static-variants/` directory under it. `BuildOptions` takes:

- `root`: the directory to read, written in place.
- `exclude`: globs on root-relative paths, such as `['assets/*.map']`. Default `[]`.
- `dotfiles`: which paths with a segment starting with `.` are listed: `'well-known'` (only `.well-known/` at the root),
  `'ignore'` or `'allow'`. `'deny'` reads as `'ignore'`. Default `'well-known'`. A dotfile without an extension needs
  its content type in `types`, keyed by its path. A mount serves a listed dotfile only when its own `dotfiles` allows it
  too.
- `compress`: `false` lists every file with no variant. Default `true`.
- `types`: content types over the built-in table, keyed by extension (`'.xyz'`) or by root-relative path, which wins
  over the extension. Default `{}`.

A file gets variants when its content type is compressible and it holds at least 1 KiB, and a variant is kept when it is
at most 95% of the file's size. Dotfiles `dotfiles` refuses, and symlinks, are left out. Two builds of one tree
write the same bytes, and a rebuild reuses the variants of files that did not change: `BuildReport.reused` counts them.

Run one build of a root at a time: each can remove what the other is writing.

### Vite

`caffeineStatic()` from `@caffeinejs/vite/plugin` runs `buildStatic` on the client build's output after Vite writes it.
It takes the `buildStatic` options but `root`. Under `vite build --watch` it writes no variants unless `compress: true`,
and it does nothing under `vite serve`.

```ts
import { caffeineStatic } from '@caffeinejs/vite/plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [caffeineStatic({ exclude: ['assets/*.map'] })],
  server: { proxy: { '/api': 'http://localhost:3000' } },
})
```

In development, run the Vite dev server for the front end and proxy the API to the Caffeine server with
`server.proxy`, as above. The port is wherever the Caffeine server listens.

### Any other tool

Run the build tool, then the CLI, with `@caffeinejs/cli` as a development dependency:

```json
{
  "scripts": {
    "build": "<tool> && caffeine static build --root dist"
  }
}
```

`--exclude GLOB` may be repeated, and `--cwd PROJECT` selects another project directory. See
[`@caffeinejs/cli`](../cli/README.md#static-releases).

## Mount options

`.serve(root, options)` adds one mount. `root` is a directory, relative to the working directory, or a `file:` URL. Every
option is optional.

| Option            | Default        | What it does                                                                                                                                                                                                              |
| ----------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prefix`          | `'/'`          | The URL prefix the files register under, without the application's base path.                                                                                                                                             |
| `anonymous`       | `false`        | Exempts every route of the mount from authentication and marks its responses `public`.                                                                                                                                    |
| `mode`            | `'manifest'`   | `'manifest'` serves what the manifest lists; `'scan'` reads the directory at start-up; `'live'` reads it per request.                                                                                                     |
| `index`           | `'index.html'` | The file name that also answers at its directory's path. `false` for none.                                                                                                                                                |
| `negotiate`       | none           | Serves files differing only in extension at their path without it, chosen by `Accept`.                                                                                                                                    |
| `dotfiles`        | `'well-known'` | Which paths with a segment starting with `.` the mount serves: `'well-known'`, `'ignore'`, `'deny'`, `'allow'`.                                                                                                           |
| `exclude`         | `[]`           | Globs of files the mount never serves: no route, no `sendFile`, no listing entry.                                                                                                                                         |
| `openapi`         | `false`        | Lists the mount's routes in a generated OpenAPI document.                                                                                                                                                                 |
| `listing`         | `false`        | Answers a directory URL without an index with a listing: `true` for JSON, or a renderer.                                                                                                                                  |
| `trailingSlash`   | see below      | `{ file, directory }`: a file URL with a trailing slash is served as without (`'serve'`) or a `404` (`'not-found'`); a directory URL without its slash is redirected to it (`'redirect'`) or served in place (`'serve'`). |
| `unrouted`        | `[]`           | Globs of files registered as no route, still sent by `sendFile`. `['**']` leaves every file off the router.                                                                                                               |
| `fallback`        | none           | The manifest key of a document that answers a browser navigation no route claims.                                                                                                                                         |
| `cacheControl`    | `'no-cache'`   | `Cache-Control` of a file `immutable` does not match. It may not name `public` or `private`.                                                                                                                              |
| `immutableMaxAge` | `365 * Day`    | How long an `immutable` file and every fingerprinted URL is cached. At least one second.                                                                                                                                  |
| `immutable`       | `[]`           | Globs of files whose names a bundler fingerprinted, such as `['assets/**']`.                                                                                                                                              |
| `headers`         | none           | `(file, path) => headers`: extra headers per file. `Cache-Control` and the headers the server computes are refused; `Vary` is merged.                                                                                     |

A directory index or listing requested without its trailing slash gets a `301` to the URL with the slash, and a file requested with one is served as without; `trailingSlash` changes either, and with it how the page's relative URLs resolve. Two mounts whose files share a top-level directory under one prefix must agree on it.

One `staticFiles(...)` takes several `.serve(...)` calls, one mount each. Two mounts that answer one URL fail start-up
with `ErrStaticRouteConflict`. When no `.serve(...)` was called, `.config(config.app.static)` reads the mounts from a
node of the configuration tree: `{ mounts: [{ root: 'web/dist', immutable: ['assets/**'] }] }`. `headers` and a `listing` renderer stay in code; the tree takes `listing: true`.

### Routes beside the application's

`staticFiles(...)` serves under the path of the application or the router it is installed on. A file at the mount's root
is a route of its own, and each top-level directory is one route.

- A miss under a served directory is a `404`. A miss elsewhere falls through to the application's routes, or to
  `fallback`.
- An application `GET` route fails start-up with `ErrRouteConflict` when its path is the URL of a file at the mount's
  root, the wildcard of a top-level directory, such as `/assets/*`, or the URL of a top-level directory that holds an
  index.
- An application route at the URL of one file under a served directory, such as `/assets/app.js`, answers instead of the
  mount.

### Dotfiles and excluded paths

`dotfiles` decides, in every mode, which paths with a segment starting with `.` the mount serves, listings and the index
a directory resolves to included. `'well-known'` serves `.well-known/` at the root alone, `'ignore'` serves none, and
`'allow'` serves all. `'deny'` serves none and answers `403` instead of `404`; it needs `mode: 'live'`, and start-up
fails on any other mode. A manifest's dotfile is served only when the build kept it too. In scan mode a dotfile without
an extension fails start-up as untyped: leave it out with `exclude: ['**/.DS_Store']`.

`exclude` globs match root-relative paths, and segments starting with `.` match too. A glob that matches a directory's
own path, such as `'secret'`, hides everything under it. An excluded file has no route, no `sendFile`, no listing entry
and no fingerprinted URL.

### OpenAPI

The mount's routes, listings included, stay out of a generated OpenAPI document, since they are served on the
application's behalf and are not part of its API. `openapi: true` lists them. Each route documents the statuses,
media types and headers it answers, and its HEAD beside its GET. Fingerprinted URLs, and a URL holding `{` or `}`, are
never listed.

### Listings

`listing` answers the URL of a directory that has no index with what the mount serves in it, under its `dotfiles`,
`exclude` and `unrouted`: `true` for JSON, or a renderer, `{ type, render(listing) }`, that writes the listing in a
format of your own. A listing holds at most 1000 entries, directories first, each list sorted by name; `truncated` says
entries were left out. It is refused with `fallback`, which answers the same URLs.

```ts
import { staticFiles, type ListingRenderer } from '@caffeinejs/static'

const plain: ListingRenderer = {
  type: 'text/plain; charset=utf-8',
  render: ({ path, directories, files }) =>
    [`/${path}`, ...directories.map(name => `${name}/`), ...files.map(file => file.name)].join('\n'),
}

staticFiles(s => s.serve('web/dist', { listing: plain }))
```

`render` receives a `DirectoryListing`: `path`, `directories`, `files` (each with `name`, `size`, `type` and
`lastModified`) and `truncated`. A file name can hold markup, so a renderer for HTML or Markdown must escape the names it
writes. A listing is `Cache-Control: private, no-cache`, or `public, no-cache` on an `anonymous` mount.

### Content negotiation

`negotiate` serves several representations of one resource at one URL and picks one by the request's `Accept`. List the
extensions in preference order:

```ts
staticFiles(s => s.serve('web/dist', { negotiate: { extensions: ['.html', '.md'] } }))
```

With `docs/guide.html` and `docs/guide.md` in the directory, `/docs/guide` answers the representation `Accept` prefers:
`text/markdown` gets `docs/guide.md`, and `text/html` gets `docs/guide.html`. Each file keeps its own URL, which never
negotiates: `/docs/guide.html` answers exactly that file whatever `Accept` says.

- A directory whose index has a sibling representation negotiates at its own URL: with `docs/index.html` and
  `docs/index.md`, `/docs/` answers by `Accept`, and so does `/docs/index`. The extension order, not `index`, picks the
  preferred representation there.
- A resource needs at least two of the listed extensions present: a lone `about.html` gets no `/about`.
- Only files the mount routes take part: `unrouted`, `exclude` and `dotfiles` leave a file out of its group. A stem the
  mount would not serve gets no URL, such as `/static.manifest.json` for `static.manifest.json.html` and
  `static.manifest.json.md`.
- `/docs/guide/` answers as `/docs/guide`, as `/hello.txt/` answers as `/hello.txt`.
- Preconditions, ranges, `HEAD` and `Accept-Encoding` work per chosen file, each with its own `ETag`. The stem URL has no
  fingerprinted alias, and `sendFile`, `assetURL` and `assetIntegrity` are unchanged.

`unmatched` decides what a request whose `Accept` names none of the extensions gets. `'preferred'`, the default, sends
the first extension's file with `200`. `'not-acceptable'` throws `ErrHTTPNotAcceptable`, which the application's error
handler answers with `406`. An absent or blank `Accept`, and a lone `*/*`, get the first extension's file in both cases.

```ts
staticFiles(s => s.serve('web/dist', { negotiate: { extensions: ['.html', '.md'], unmatched: 'not-acceptable' } }))
```

Every negotiated answer, `200`, `304`, `HEAD` and `406` alike, names `Accept` in `Vary`; a file's answer also names
`Accept-Encoding`, and a `Vary: *` from `headers` covers both. A CDN or proxy in front of the server must honor `Vary`,
or not cache any negotiated URL, a directory's such as `/docs/` included: one that keys on the URL alone hands the first
representation it stored to every client.

Start-up fails with `ErrConfiguration` for fewer than two extensions, an entry that is not a leading dot and a name, a
repeated extension ignoring case, two files for one extension of one resource (`guide.html` and `guide.HTML`), and two
representations of one resource served as the same media type (`.yml` and `.yaml`), which `Accept` could not tell apart.
Negotiation works in `manifest` and `scan` modes: a `live` mount with `negotiate` fails start-up.

## Single-page applications

There are two ways to answer a client-side route.

`fallback` answers a browser navigation to any URL under the prefix that no route claims with one document:

```ts
staticFiles(s => s.serve('web/dist', { anonymous: true, fallback: 'index.html' }))
```

`isDocumentRequest` decides. A URL whose last segment has an extension other than `.html` names a file and stays a
`404`, and so does a request that is not a navigation, such as a `fetch`. A request that sends neither Fetch Metadata
nor `Accept` gets the document. Application routes at other paths, such as `/api/users`, still answer their own URLs. An
application `GET` route at the fallback's prefix, or a `GET` wildcard there, fails start-up with `ErrRouteConflict`.

When client routes need different authorization, declare them as application routes that return the document with
`sendFile`, each router with its own policy, and keep the document off the mount's own routes with `unrouted`:

```ts
import { ErrHTTPNotFound, type IContext, Router } from '@caffeinejs/http'
import { isDocumentRequest, sendFile, staticFiles } from '@caffeinejs/static'

const DIST = 'web/dist'

const shell = (ctx: IContext) => sendFile(ctx, 'index.html', DIST)

const clientRoute = (ctx: IContext) => {
  if (isDocumentRequest(ctx)) {
    return shell(ctx)
  }

  throw new ErrHTTPNotFound(`Route ${ctx.req.method}:${ctx.req.url} not found`)
}

const site = staticFiles(s => s.serve(DIST, { unrouted: ['index.html'], anonymous: true }))

const publicPages = new Router()
  .authorize({ allowAnonymous: true })
  .get('/', shell)
  .get('/login', shell)
  .get('/*', clientRoute)

const memberPages = new Router().authorize().get('/dashboard', shell).get('/dashboard/*', clientRoute)
```

Install them on an application with an authentication scheme: `.use(authentication())`, the gate from
`@caffeinejs/http`, then `.use(site)` and `.mount(publicPages, memberPages)`. Without the gate, start-up fails on the
routes that `.authorize()` protects. An anonymous request for `/dashboard` then meets the authentication scheme's
challenge before it reaches the document.

`sendFile` answers with the mount's own headers, `Accept-Encoding`, preconditions and ranges included, and the
`Cache-Control` it sends names `private`, never `public`. [`examples/04-spa-dashboard`](../examples/04-spa-dashboard)
declares public, member and admin pages this way.

The path `sendFile`, `assetURL` and `assetIntegrity` take is the file's manifest key, such as `'assets/app.js'`. With a
leading `/` it is read as a URL path, percent-decoded, so a handler of a mount at `/` can pass `ctx.req.path`. A path
the manifest does not list, `..` included, is a `404` from `sendFile`. A status other than `200` that the handler set is
kept, and a `Range` is then ignored.

## Fingerprinted URLs

Each routed file also answers at a URL with a fingerprint before its extension: `assets/logo.png` at
`assets/logo.Ab12-Cd_34.png`. The fingerprint is the first 10 characters of the file's base64url SHA-256. That URL is
cached `immutable` for `immutableMaxAge`, and a stale fingerprint is a `404`.

`assetURL(ctx, path)` returns the URL, with the application's base path and the mount's prefix, and `assetIntegrity(ctx,
path)` returns the file's subresource integrity value, `sha256-<base64>`:

```ts
import { HTML } from '@caffeinejs/html'
import { Controller, Get, type IContext } from '@caffeinejs/http'
import { assetIntegrity, assetURL } from '@caffeinejs/static'

@Controller('/')
class HomeController {
  @Get('/', p => [p.context()])
  home(ctx: IContext) {
    const href = assetURL(ctx, 'site.css')
    const integrity = assetIntegrity(ctx, 'site.css')

    return HTML(`<link rel="stylesheet" href="${href}" integrity="${integrity}">`)
  }
}
```

Both throw `ErrStaticFileUnavailable` for a file the mount does not list. Like `sendFile`, they also throw it on a
request that matched no route, such as one an error handler answers. `assetURL` also throws for a file `unrouted` keeps
off the router, which has no fingerprinted URL; `assetIntegrity` does not.

## Caching

- A file `immutable` matches, and every fingerprinted URL, gets `max-age=<immutableMaxAge in seconds>, immutable`.
  List in `immutable` only files whose names a bundler fingerprinted, such as `['assets/**']` from a bundler that
  hashes every name there: a file whose name stays the same when its bytes change would be kept stale for that long.
- Any other file gets `cacheControl`, `no-cache` by default, so every reuse is revalidated against its `ETag`.
- The `Cache-Control` a mount sends names `private`, unless `anonymous: true` makes it `public`.
- Each representation has its own strong `ETag`: the identity and each content coding.
- Conditional requests and a single `Range` are honored.

## Development without a build

`mode: 'scan'` reads the directory at start-up instead of the manifest: no build step, and no variants. It is refused
where `NODE_ENV` is `production`, with `ErrStaticScanInProduction`, unless the builder calls `.allowProduction()`.

## Live directories

`mode: 'live'` reads the disk on every request, so a file written after start-up is served: for a directory that
changes while the server runs, such as uploads. It has no manifest and no compressed variants, and a file has no
fingerprinted URL. The `ETag` is weak, from the size and the modification time, which a client cannot compare
strongly: an `If-Match` naming it fails, and a download cannot resume with `If-Range`. A live mount is allowed where `NODE_ENV` is `production`.

```ts
staticFiles(s =>
  s.serve('uploads', {
    prefix: '/uploads',
    mode: 'live',
    listing: true,
    headers: () => ({ 'content-security-policy': 'sandbox' }),
  }),
)
```

- `sendFile`, `assetURL` and `assetIntegrity` do not read a live mount.
- `fallback`, `unrouted` and `negotiate` are refused on it.
- Start-up fails when another mount of the same `staticFiles(...)` has a file under its prefix, or when its prefix lies
  under another mount's directory or fallback.
- A symlink under the root, and a path that differs from a file's name only in case, answer `404`. On a case-folding
  Linux directory a case alias is not detected.
- A path the server cannot look up for a reason other than its absence, such as a file under a directory it cannot
  search, answers `403`. A GET for a file whose open fails for a reason other than its absence, such as its
  permissions, reaches the application's error handler as `ErrStaticFileUnreadable`, a `500` by default. A file
  missing at the open, a directory listing that cannot be read, and a file that is no longer the one checked once it
  opens answer `404`.
- Write a file to a temporary name and rename it into place: a file still being written is served cut short.
- It serves uploaded HTML and SVG as such from the application's origin. On a directory that holds uploads, set
  `headers` to send `content-security-policy: sandbox`, as above. `headers` runs per request on a live mount, and a
  header it may not set fails that request, not start-up.
- A live listing holds the directories the mount's rules do not hide, empty ones included. It keeps the first 1000
  entries the directory yields, and stops reading after 10000.

## Verify a release

A mount checks each listed file's size at start-up, not its bytes, so a file replaced at the same length is served under
the old `ETag`. Verify the directory that will be deployed, in CI or just before the deploy:

```ts
import { verifyStatic } from '@caffeinejs/static/build'

const { files, variants, bytes } = await verifyStatic({ root: 'staged/web' })
```

`verifyStatic` reads the release without modifying it. It checks each stored object's length and SHA-256, then checks
that each `gzip`, Brotli or zstd variant decodes to its file's length and SHA-256. Its `bytes` includes the stored
variants. A failure rejects with `ErrStaticManifest`, which identifies the failing object. The CLI runs the same check:

```sh
caffeine static verify --root staged/web
```

`build` reports the uncompressed bytes. `verify` reports every stored byte checked, compressed variants included.

## License

[MIT](LICENSE)
