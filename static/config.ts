import type { Duration } from '@caffeinejs/std/duration'

import type { ListingRenderer } from './listing.js'
import type { DotfilePolicy, ManifestFile } from './manifest/manifest.js'
import type { Negotiation } from './negotiate.js'

/** What `.serve(...)` accepts as a mount root: a directory, named or as a `file:` URL. */
export type StaticRoot = string | URL

/** How a mount answers a URL whose trailing slash does not match what it names. */
export interface TrailingSlash {
  /** Whether a file's URL with a trailing slash is served as without it or answered `404`. Defaults to `'serve'`. */
  readonly file?: 'serve' | 'not-found'
  /**
   * Whether a directory's URL without its trailing slash gets a `301` to the one with it or is served in place.
   * Defaults to `'redirect'`.
   */
  readonly directory?: 'redirect' | 'serve'
}

/** How a mount serves its root. */
export interface MountOptions {
  /** URL prefix the files register under, without the application's base path. Default `'/'`. */
  prefix?: string
  /**
   * Opens every route of the mount to anonymous callers and marks its responses `public`, which lets shared caches keep
   * them. Defaults to `false`.
   */
  anonymous?: boolean
  /**
   * Where the files come from: the build's `'manifest'` (the default), a `'scan'` of the directory at start-up, or the
   * `'live'` directory on each request. For a directory of uploads, set `headers` to send `content-security-policy:
   * sandbox`.
   */
  mode?: 'manifest' | 'scan' | 'live'
  /** The file name that also answers at its directory's URL, or `false` for none. Defaults to `'index.html'`. */
  index?: string | false
  /**
   * Serves files that differ only in extension, such as `guide.html` and `guide.md`, at one URL, chosen by `Accept`.
   * Refused on a live mount.
   */
  negotiate?: Negotiation
  /**
   * How to answer a URL whose trailing slash does not match what it names. Mounts whose files share a top-level
   * directory under one prefix must agree on it.
   */
  trailingSlash?: TrailingSlash
  /**
   * Which paths with a segment starting with `.` the mount serves; `'deny'` needs `mode: 'live'`. Defaults to
   * `'well-known'`.
   */
  dotfiles?: DotfilePolicy
  /** Globs of root-relative paths the mount never serves, by route, `sendFile` or listing. Defaults to `[]`. */
  exclude?: readonly string[]
  /** Lists the mount's routes in a generated OpenAPI document. Defaults to `false`. */
  openapi?: boolean
  /** Globs of files to keep off the router, still sent by `sendFile`, such as `['index.html']`. Defaults to `[]`. */
  unrouted?: readonly string[]
  /**
   * Answers the URL of a directory without an index with a listing: `true` for JSON, or a {@link ListingRenderer}.
   * Defaults to `false`; refused with `fallback`.
   */
  listing?: boolean | ListingRenderer
  /**
   * The manifest key of the document that answers a single-page application's client-side routes, such as
   * `'index.html'`.
   */
  fallback?: string
  /** `Cache-Control` of a file `immutable` does not match, without `public` or `private`. Defaults to `'no-cache'`. */
  cacheControl?: string
  /**
   * How long an `immutable` file and every fingerprinted URL is cached, at least one second. Defaults to `365 * Day`.
   */
  immutableMaxAge?: Duration
  /**
   * Globs of files cached for `immutableMaxAge`, such as `['assets/**']`; `[]` by default. List only files whose names
   * change with their bytes.
   */
  immutable?: readonly string[]
  /**
   * Extra headers for a file, such as a CSP on a document. `Cache-Control` and the headers the server computes are
   * refused.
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

/** One mount the plugin serves. */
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
