import type { Duration } from '@caffeinejs/std/duration'

import type { ListingRenderer } from './listing.js'
import type { DotfilePolicy, ManifestFile } from './manifest/manifest.js'
import type { Negotiation } from './negotiate.js'

/** What `.serve(...)` accepts as a mount root: a directory, named or as a `file:` URL. */
export type StaticRoot = string | URL

/** How a mount answers a URL whose trailing slash does not match what it names. Every member is optional. */
export interface TrailingSlash {
  /**
   * A file's URL with a trailing slash, such as `docs/guide.html/`, a negotiated `docs/guide/` or a fingerprinted
   * URL's. `'serve'` answers as without the slash, so the file's relative URLs resolve one level deeper; `'not-found'`
   * answers `404`. Default `'serve'`.
   */
  readonly file?: 'serve' | 'not-found'
  /**
   * A directory's URL without its trailing slash, such as `docs` or the mount's prefix, where an index or a listing
   * answers. `'redirect'` answers `301` to the URL with the slash, so the page's relative URLs resolve against the
   * directory; `'serve'` answers the index or the listing in place, so they resolve against its parent. Default
   * `'redirect'`.
   */
  readonly directory?: 'redirect' | 'serve'
}

/** How a mount serves its root. Every member is optional. */
export interface MountOptions {
  /** URL prefix the files register under, without the application's base path. Default `'/'`. */
  prefix?: string
  /**
   * Open every route of this mount to anonymous callers, and mark its responses `public`. Default `false`.
   *
   * Without it the routes answer to the application's policy, which leaves them open unless the application
   * requires authentication by default, and every response is `private`, since that policy may be a cookie. A
   * single-page application's bundle wants it: the page that has not signed in yet still loads its scripts. A caller
   * with a credential is still identified, and the application's global guards run on such a route.
   */
  anonymous?: boolean
  /**
   * `'manifest'` serves what `static.manifest.json` lists. `'scan'` reads the directory at start-up instead, with no
   * build step and no compressed variants, and is refused where `NODE_ENV` is `production` unless
   * `allowProduction()` is called. `'live'` reads the disk on every request, so a file written after start-up is
   * served: no manifest, no compressed variant, no fingerprinted URL, and a weak `ETag` from size and modification
   * time, which a client cannot compare strongly: an `If-Match` naming it fails, and a download cannot resume with
   * `If-Range`. Default `'manifest'`.
   *
   * A live mount is allowed in production. Symlinks and case aliases under its root are a `404`; on a case-folding
   * Linux directory a case alias is not detected. A path it cannot look up for another reason, such as a file under a
   * directory it cannot search, is a `403`, and a GET for a file whose open fails for a reason other than its absence
   * reaches the application's error handler as `ErrStaticFileUnreadable`, a `500` by default. Write a file to a temporary name and rename it into place: a file
   * still being written is served cut short. It serves uploaded HTML and SVG as such from the application's origin:
   * set `headers: () => ({ 'content-security-policy': 'sandbox' })` on one that holds uploads. `sendFile`,
   * `assetURL` and `assetIntegrity` do not read it; `fallback`, `unrouted` and `negotiate` are refused on it, and so
   * is a prefix under which another mount of the same `staticFiles(...)` has a file, or which lies under another
   * mount's directory or fallback.
   */
  mode?: 'manifest' | 'scan' | 'live'
  /**
   * The file name that also answers at its directory's path: `docs/index.html` at `docs/`, and a root one at the
   * prefix. That path without its trailing slash gets a `301` to it, so the page's relative URLs resolve, unless
   * `trailingSlash.directory` is `'serve'`. `false` for none. Default `'index.html'`.
   */
  index?: string | false
  /**
   * Serves files that differ only in one of `extensions`, such as `docs/guide.html` and `docs/guide.md`, at their
   * path without the extension, `docs/guide`, choosing by `Accept`; a directory whose index has such a sibling
   * negotiates at its own URL too, preferring by `extensions` whatever `index` names. Each file keeps its own URL,
   * which never negotiates. Only files the mount routes take part, and only where two or more exist. Every
   * negotiated answer names `Accept` in `Vary`. Refused on a live mount. Default: none.
   */
  negotiate?: Negotiation
  /**
   * How a URL whose trailing slash does not match what it names is answered: a file's served as without the slash,
   * and a directory's redirected to it, unless this says otherwise. Two mounts whose files share a top-level directory
   * under one prefix must agree on it.
   */
  trailingSlash?: TrailingSlash
  /**
   * Which paths with a segment starting with `.` the mount serves, in every mode, listings and the index a directory
   * resolves to included. `'deny'` answers `403` and needs `mode: 'live'`. A manifest's dotfile is served only when
   * the build kept it too. In scan mode a dotfile without an extension fails start-up as untyped: exclude it, such as
   * `exclude: ['**`&#47;`.DS_Store']`. Default `'well-known'`.
   */
  dotfiles?: DotfilePolicy
  /**
   * Globs of root-relative paths the mount never serves: no route, no `sendFile`, no listing entry, no fingerprinted
   * URL. Segments starting with `.` match too. A glob matching a directory's own path, such as `'secret'`, hides
   * everything under it. Default `[]`.
   */
  exclude?: readonly string[]
  /**
   * Lists the mount's routes, listings included, in a generated OpenAPI document. Default `false`: they are served on
   * the application's behalf and are not part of its API. Fingerprinted URLs, and a URL holding `{` or `}`, are never
   * listed. Each route documents the statuses, media types and headers it answers, and its HEAD beside its GET.
   */
  openapi?: boolean
  /**
   * Globs of files registered as no route, still sent by `sendFile`, such as a single-page application's shell
   * `['index.html']`, or `['**']` for a bundle served only through `sendFile`. Such a file has no fingerprinted URL.
   * Default `[]`.
   */
  unrouted?: readonly string[]
  /**
   * Answers a directory URL with a listing of what the mount serves in it, when the directory has no index: `true` for
   * JSON, or a {@link ListingRenderer}. Only what the mount serves is listed, under its `dotfiles`, `exclude` and
   * `unrouted`, at most 1000 entries. Refused with `fallback`. Default `false`.
   */
  listing?: boolean | ListingRenderer
  /**
   * Manifest key of a document, such as a single-page application's shell `'index.html'`, that answers a browser
   * navigation to any URL under the prefix no route claims. Default: none.
   *
   * `isDocumentRequest` decides: a URL whose last segment has an extension other than `.html` names a file and stays
   * a 404, and so does a request whose Fetch Metadata, or failing that `Accept`, says it is not a navigation. A
   * request that sends neither header gets the document.
   */
  fallback?: string
  /**
   * `Cache-Control` of a file `immutable` does not match, after the `public` or `private` the mount derives. It may
   * not name either. Default `'no-cache'`, so every reuse is revalidated against the `ETag`.
   */
  cacheControl?: string
  /**
   * How long a file `immutable` matches, and every fingerprinted URL, is cached, written as `max-age` in whole seconds
   * with `immutable`. At least one second. Default `365 * Day`.
   */
  immutableMaxAge?: Duration
  /**
   * Globs of files whose names a bundler fingerprinted, such as `['assets/**']`, cached for `immutableMaxAge`. Never
   * a file whose name stays the same when its bytes change. Default `[]`.
   */
  immutable?: readonly string[]
  /**
   * Extra headers for a file, computed once per file at start-up, such as CORS on fonts or a CSP on a document.
   * `Vary` merges with the server's; `Cache-Control` and the headers the server computes are refused. On a live mount
   * it runs per request, and a refused header fails that request instead of start-up.
   */
  headers?: (
    file: Pick<ManifestFile, 'type' | 'size' | 'lastModified'>,
    path: string,
  ) => Readonly<Record<string, string>> | undefined
}

/** One mount as a configuration tree carries it: the root and the data members of {@link MountOptions}. */
export interface StaticMountConfig extends Readonly<Omit<MountOptions, 'headers' | 'listing'>> {
  readonly root: string
  /** `true` for a JSON listing; a renderer stays in code. */
  readonly listing?: boolean
}

/** What `StaticBuilder.config` accepts. */
export interface StaticOptions {
  mounts?: readonly StaticMountConfig[]
}

/** One mount the plugin serves: its root as given and resolved, and its options. */
export interface ResolvedMount {
  /** The root as `.serve(...)` resolved it, absolute. */
  readonly root: string
  readonly options: MountOptions
}

/** What the plugin serves, folded from the builder. */
export interface ResolvedStatic {
  readonly mounts: readonly ResolvedMount[]
  readonly allowProduction: boolean
}
