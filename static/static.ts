import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { join, posix, relative } from 'node:path'

import {
  accessControlExempt,
  appendVary,
  ErrConfiguration,
  ErrRouteConflict,
  kErrorHandlingOptions,
  literalPrefix,
  mediaTypeEssence,
  normalizeRoutePath,
  parseRoutePattern,
  Router,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
  type IContext,
  type RouteMatcher,
  type RouteResponse,
  type RouteResponseContent,
  type RouteResponseHeader,
} from '@caffeinejs/http'
import { Day, Second, formatDuration, truncate } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { asRequested, escaped, notFound, toDirectory, unslashed } from './_directory.js'
import { StaticBuilder, kBuild } from './builder.js'
import type { MountOptions, ResolvedMount, TrailingSlash } from './config.js'
import { contentTypeOf } from './content_type.js'
import { ErrStaticRouteConflict, ErrStaticScanInProduction } from './errors.js'
import { JSON_LISTING, manifestListings, sendListing, type DirectoryListing, type ListingRenderer } from './listing.js'
import { liveHandler } from './live.js'
import {
  base64URL,
  covers,
  nameProblem,
  pathServed,
  type DotfilePolicy,
  type ManifestFile,
  type StaticManifest,
  validContentTypeHeader,
} from './manifest/manifest.js'
import { readManifest } from './manifest/read.js'
import { groupOf, negotiated, negotiatedGroups, negotiationOf, type NegotiatedGroup } from './negotiate.js'
import { readFileEntry, scan, type ScanOptions } from './scan/scan.js'
import {
  FileResponder,
  prepareFile,
  rootOnDisk,
  type FilePolicy,
  type PreparedFile,
  type Representation,
} from './serve.js'
import { isDocumentRequest } from './spa.js'

/** Authors static file serving through {@link StaticBuilder}. */
export type StaticConfigurer<C = unknown> = HTTPPluginConfigurer<StaticBuilder, C>

/** One mount as a static helper finds it: its root as `.serve(...)` resolved it, and every file it lists. */
export interface ServedMount {
  readonly root: string
  readonly files: ReadonlyMap<string, PreparedFile>
  /** The path `staticFiles(...)` is installed under, percent-encoded as a request spells it. */
  readonly path: string
  /** Each routed file's fingerprinted URL under {@link path}, percent-encoded, by its manifest key. */
  readonly urls: ReadonlyMap<string, string>
  /** Whether the mount reads the disk per request, which the static helpers do not. */
  readonly live: boolean
}

/** What `sendFile`, `assetURL` and `assetIntegrity` read for a route: its server's mounts. */
export interface ServedMounts {
  readonly mounts: readonly ServedMount[]
}

/** Where a route keeps the mounts of the `staticFiles()` covering it, for `sendFile`, `assetURL` and `assetIntegrity`. */
export const kServedMounts: unique symbol = Symbol('caffeine.static.served-mounts')

/** Where the plugin logs: one line per mount at start-up. */
type StaticLog = { info(fields: object, message: string): void }

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /** Marks one `staticFiles(...)`'s own routes, so its checks pass over them and check another's. */
    staticRoute?: symbol
    /** Written by `staticFiles()` for every route it covers: the mounts the static helpers read. */
    [kServedMounts]?: ServedMounts
  }
}

/** A mount read and checked at start-up, ready to register. */
export interface PreparedMount extends Omit<ServedMount, 'path' | 'urls'> {
  readonly prefix: string
  readonly anonymous: boolean
  readonly openapi: boolean
  readonly index: string | false
  /** The file `fallback` names, which answers a navigation under the prefix no route claims. */
  readonly fallback: PreparedFile | undefined
  readonly mode: 'manifest' | 'scan' | 'live'
  /** The files registered as routes: every file `unrouted` does not match. */
  readonly routed: readonly PreparedFile[]
  /** Each routed file's fingerprinted URL path under the mount, and the file answering it, cached as immutable. */
  readonly aliases: ReadonlyMap<string, PreparedFile>
  readonly dotfiles: DotfilePolicy
  readonly exclude: readonly string[]
  /** How a URL whose trailing slash does not match what it names is answered, normalized. */
  readonly trailingSlash: Required<TrailingSlash>
  /** Headers and `Cache-Control` of every file, a live one's included. */
  readonly policy: FilePolicy
  /** The root's real path, native on a live mount: a live request's path must resolve to exactly this joined with it. */
  readonly real: string
  /** What writes the mount's listings, or `undefined` when `listing` is off. */
  readonly listing: ListingRenderer | undefined
  /** The listing of each directory without an index, by its path under the mount: none on a live mount. */
  readonly listings: ReadonlyMap<string, DirectoryListing>
  /** `Cache-Control` of a listing, which has no validator to revalidate against. */
  readonly listingCacheControl: string
  /** Each group of representations by its path without the extension: none on a live mount. */
  readonly negotiated: ReadonlyMap<string, NegotiatedGroup>
}

// What the server computes for every file; `headers(file)` may not set them.
const COMPUTED = new Set([
  'cache-control',
  'content-type',
  'content-length',
  'transfer-encoding',
  'content-encoding',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
  'x-content-type-options',
])

// A name with a fingerprint before its extension: the name without it is the first group and the extension, if any.
const FINGERPRINTED = /^(.+)\.[\w-]{10}(\.[^.]*)?$/s

// The request headers `isDocumentRequest` decides on: a fallback's answer varies with them.
const NAVIGATION_HEADERS = ['Sec-Fetch-Mode', 'Sec-Fetch-Dest', 'Accept'] as const

/**
 * Serves static files from a manifest, as a plugin: `.use(staticFiles(s => s.serve(root)))`.
 *
 * Each mount reads `static.manifest.json`, which `buildStatic()` from `@caffeinejs/static/build` writes, and serves
 * the files it lists and nothing else, every header computed at start-up: in manifest and scan mode a request reads no file system metadata.
 * A file at the mount's root is a route of its own, and each directory under it is one route answering from the
 * files it lists, so a miss under a directory is a `404` and a miss elsewhere falls through to the application's
 * routes, or, on a mount with a `fallback`, answers a navigation with that file. Compressed variants are negotiated by
 * `Accept-Encoding` and are never URLs of their own. Each routed file also answers at a fingerprinted URL, the one
 * `assetURL` returns, cached as `immutable` for `immutableMaxAge`; a stale fingerprint names no file, and a file
 * already at that URL fails start-up.
 *
 * Start-up fails loudly: a missing manifest, a listed file that is not there, not a regular file or of another size,
 * and two files answering one URL each name the file and the fix. In manifest mode it reads no listed file's bytes, so
 * a file replaced at the same length is served under the old `ETag`: run `verifyStatic()` on the release before
 * deploying it. Application routes are not checked against the files: one at exactly a file's URL, or at a fallback's
 * prefix or a wildcard there, fails start-up as a duplicate route (`ErrRouteConflict`), and one under a directory of
 * files wins, except at a top-level directory's own URL when the directory holds an index, which is a route of its own.
 * A `mode: 'live'` mount instead reads the disk on each request, from one wildcard route under its prefix, so a file
 * written after start-up is served. Install it once where it serves: on the application or a listener it serves at the server's paths, on a router or a
 * controller under that one's path. It asks a matcher built with the server's own factory how its routes rank, so it
 * serves under any matcher. One `staticFiles(...)` takes several `.serve(...)` calls.
 */
export function staticFiles<C = unknown>(configure?: StaticConfigurer<C>): HTTPPlugin<C> {
  return {
    async register(context) {
      const builder = new StaticBuilder()
      configure?.(builder, context)
      const { mounts, allowProduction } = builder[kBuild]()
      const prepared = await Promise.all(mounts.map(mount => prepareMount(mount, allowProduction)))

      for (const mount of prepared) {
        if (mount.mode === 'scan') {
          context.logger.warn(
            { root: mount.root },
            allowProduction && isProduction()
              ? 'Static files are served in scan mode in production'
              : 'Static files are served in scan mode: a snapshot taken at start-up, without compressed variants',
          )
        }
      }

      return new StaticFiles(prepared, context.logger).register(context)
    },
  }
}

async function prepareMount({ root, options }: ResolvedMount, allowProduction: boolean): Promise<PreparedMount> {
  const mode = options.mode ?? 'manifest'

  if (mode === 'scan' && isProduction() && !allowProduction) {
    throw new ErrStaticScanInProduction(root)
  }

  const dotfiles = options.dotfiles ?? 'well-known'
  const exclude = options.exclude ?? []

  if (dotfiles === 'deny' && mode !== 'live') {
    throw new ErrConfiguration(
      errMessage(`Cannot serve "${root}": dotfiles 'deny' answers 403 only on a live mount`)
        .solutions(`Set dotfiles to 'ignore', which answers 404`, "Set mode: 'live' on the mount")
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  const { policy, aliasCacheControl } = policyOf(root, options)
  const prefix = prefixOf(root, options.prefix)
  const anonymous = options.anonymous === true
  const openapi = options.openapi === true
  const index = options.index ?? 'index.html'
  const listing = listingOf(root, options)
  const negotiation = negotiationOf(root, options.negotiate)
  const trailingSlash: Required<TrailingSlash> = {
    file: options.trailingSlash?.file === 'not-found' ? 'not-found' : 'serve',
    directory: options.trailingSlash?.directory === 'serve' ? 'serve' : 'redirect',
  }
  const listingCacheControl = `${anonymous ? 'public' : 'private'}, no-cache`

  if (mode === 'live') {
    return {
      root,
      files: new Map(),
      prefix,
      anonymous,
      openapi,
      index,
      fallback: undefined,
      mode,
      routed: [],
      aliases: new Map(),
      dotfiles,
      exclude,
      trailingSlash,
      policy,
      real: liveRoot(root, options),
      live: true,
      listing,
      listings: new Map(),
      listingCacheControl,
      negotiated: new Map(),
    }
  }

  const manifest = mode === 'scan' ? await scanned(root, { dotfiles, exclude }) : await readManifest(root)
  const disk = rootOnDisk(root)
  const files = new Map<string, PreparedFile>()
  const prepared = Object.entries(manifest.files)
    .filter(([path]) => pathServed(path, { dotfiles, exclude }) === 'serve')
    .map(([path, entry]) => prepareFile(disk, path, entry, policy))

  for (const file of prepared) {
    files.set(file.path, file)
  }

  const fallback = options.fallback === undefined ? undefined : files.get(options.fallback)

  if (options.fallback !== undefined && fallback === undefined) {
    throw new ErrConfiguration(
      errMessage(`Cannot serve "${root}": fallback "${options.fallback}" names no file the mount lists`)
        .solutions('Set fallback to a file the mount lists, as its manifest key, such as "index.html"')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  const unrouted = options.unrouted ?? []
  const routed = unrouted.includes('**') ? [] : prepared.filter(file => !covers(file.path, unrouted))

  return {
    root,
    files,
    prefix,
    anonymous,
    openapi,
    index,
    fallback,
    mode,
    routed,
    dotfiles,
    exclude,
    trailingSlash,
    policy,
    real: disk.real,
    live: false,
    listing,
    listings:
      listing === undefined
        ? new Map()
        : manifestListings(
            routed.map(file => [file.path, manifest.files[file.path]!] as const),
            index,
          ),
    listingCacheControl,
    negotiated:
      negotiation === undefined ? new Map() : negotiatedGroups(root, routed, negotiation, { dotfiles, exclude }),
    aliases: new Map(
      routed.map(file => [
        fingerprinted(file.path, file.hash),
        { ...file, cacheControl: { route: aliasCacheControl, sendFile: file.cacheControl.sendFile } },
      ]),
    ),
  }
}

/** The renderer of the mount's listings, refusing one beside `fallback` or with a type no header can carry. */
function listingOf(root: string, options: MountOptions): ListingRenderer | undefined {
  const listing = options.listing === true ? JSON_LISTING : options.listing || undefined

  if (listing === undefined) {
    return undefined
  }

  if (options.fallback !== undefined) {
    throw new ErrConfiguration(
      errMessage(`Cannot serve "${root}": listing and fallback both answer the mount's directory URLs`)
        .solutions('Remove listing or fallback from the mount')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  if (!validContentTypeHeader(listing.type)) {
    throw new ErrConfiguration(
      errMessage(`Cannot serve "${root}": the listing renderer's type is not a valid Content-Type`)
        .solutions("Set type to a media type such as 'text/markdown; charset=utf-8'")
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  return listing
}

/**
 * The native real path of a live mount's root, refusing what a live mount cannot serve: `fallback`, `unrouted`,
 * `negotiate`, and a root that is not a directory.
 */
function liveRoot(root: string, options: MountOptions): string {
  const refuse = (problem: string, ...solutions: string[]) =>
    new ErrConfiguration(
      errMessage(`Cannot serve "${root}": ${problem}`)
        .solutions(...solutions)
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )

  if (options.fallback !== undefined) {
    throw refuse(
      'fallback is not supported in live mode',
      'Remove fallback from the mount',
      "Serve the directory with mode 'manifest' or 'scan'",
    )
  }

  if ((options.unrouted ?? []).length > 0) {
    throw refuse(
      'unrouted is not supported in live mode',
      'Add the files to exclude instead',
      "Serve the directory with mode 'manifest' or 'scan'",
    )
  }

  if (options.negotiate !== undefined) {
    throw refuse(
      'negotiate is not supported in live mode',
      'Remove negotiate from the mount',
      "Serve the directory with mode 'manifest' or 'scan'",
    )
  }

  let real: string | undefined
  try {
    real = realpathSync.native(root)
  } catch {
    real = undefined
  }

  if (real === undefined || !statSync(real).isDirectory()) {
    throw refuse('the root does not exist or is not a directory', 'Create the directory before the server starts')
  }

  return real
}

/** `path` with the first 10 characters of its hash before its extension: `logo.png` → `logo.Ab12-Cd_34.png`. */
function fingerprinted(path: string, hash: string): string {
  const ext = posix.extname(path)
  return `${path.slice(0, path.length - ext.length)}.${base64URL(hash).slice(0, 10)}${ext}`
}

/** The manifest a scan of `root` makes, every file hashed and none with variants. */
async function scanned(root: string, options: ScanOptions): Promise<StaticManifest> {
  const { files } = await scan(root, options)
  // Keyed by the site's paths, "__proto__" among them.
  const entries: Record<string, ManifestFile> = Object.create(null)

  // One file at a time, as the build reads them: a tree of thousands would otherwise open them all at once.
  for (const file of files) {
    entries[file.path] = await readFileEntry(root, file.path, file.type)
  }

  return { version: 1, files: entries }
}

/**
 * Decides `Cache-Control` and the extra headers per file, and `Cache-Control` of the fingerprinted URLs, refusing an
 * option that would override what the mount derives.
 */
function policyOf(
  root: string,
  options: MountOptions,
): { readonly policy: FilePolicy; readonly aliasCacheControl: string } {
  const cacheControl = options.cacheControl ?? 'no-cache'
  assertHeader(root, 'cacheControl', 'cache-control', cacheControl)

  // Only unquoted commas separate directives. Leave the quoted values as the caller wrote them.
  const directives = cacheControl
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .split(',')
    .map(directive => directive.trim())
    .filter(Boolean)
  const scope = directives.find(directive => /^(?:public|private)$/i.test(directive.split('=', 1)[0]!.trim()))

  if (scope !== undefined) {
    throw new ErrConfiguration(
      errMessage(`Cannot serve "${root}": cacheControl names "${scope}", which the mount derives from anonymous`)
        .solutions(`Remove "${scope}" from cacheControl`, 'Set anonymous: true on the mount for public responses')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  const maxAge = truncate(options.immutableMaxAge ?? 365 * Day, Second)

  if (maxAge < Second) {
    throw new ErrConfiguration(
      errMessage(
        `Cannot serve "${root}": immutableMaxAge is ${formatDuration(options.immutableMaxAge!)}, under the one second Cache-Control can carry`,
      )
        .solutions('Set immutableMaxAge to at least 1 * Second, such as 365 * Day')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  const immutable = options.immutable ?? []
  const immutableDirective = `max-age=${Math.floor(maxAge / Second)}, immutable`
  const directive = (path: string) => (covers(path, immutable) ? immutableDirective : cacheControl.trim())
  const scoped = (scopeName: string, path: string) => [scopeName, directive(path)].filter(Boolean).join(', ')
  const routeScope = options.anonymous === true ? 'public' : 'private'

  return {
    policy: {
      routeCacheControl: path => scoped(routeScope, path),
      sendFileCacheControl: path => scoped('private', path),
      headers: (path, file) => extraHeaders(root, path, file, options.headers),
    },
    aliasCacheControl: `${routeScope}, ${immutableDirective}`,
  }
}

function extraHeaders(
  root: string,
  path: string,
  file: Pick<ManifestFile, 'type' | 'size' | 'lastModified'>,
  headers: MountOptions['headers'],
): Readonly<Record<string, string>> | undefined {
  const given = headers?.(file, path)

  if (given === undefined) {
    return undefined
  }

  const lowered: Record<string, string> = {}

  for (const [name, value] of Object.entries(given)) {
    const key = name.toLowerCase()

    if (key === '__proto__') {
      throw new ErrConfiguration(
        errMessage(
          `Cannot serve "${root}": headers(file) returned "__proto__" for "${path}", which a reply cannot send`,
        )
          .solutions('Remove "__proto__" from what headers(file) returns')
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    if (COMPUTED.has(key)) {
      throw new ErrConfiguration(
        errMessage(`Cannot serve "${root}": headers(file) returned "${key}" for "${path}", which the server computes`)
          .solutions(
            key === 'cache-control'
              ? 'Set cacheControl, immutable or immutableMaxAge on the mount instead'
              : `Remove "${key}" from what headers(file) returns`,
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    assertHeader(root, `headers(file) for "${path}"`, name, value)
    lowered[key] = value
  }

  return lowered
}

function assertHeader(root: string, option: string, name: string, value: string): void {
  try {
    validateHeaderName(name)
    validateHeaderValue(name, value)
  } catch {
    throw new ErrConfiguration(
      errMessage(`Cannot serve "${root}": ${option} sets an invalid HTTP header ${JSON.stringify(name)}`)
        .solutions(`Supply a valid header name and value in ${option}`)
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }
}

/**
 * `'/'`, or the prefix with one leading and one trailing slash, refused by the rules a file's name answers to: every
 * URL the mount registers starts with it.
 */
function prefixOf(root: string, prefix: string | undefined): string {
  const normalized = `${literalPrefix(prefix ?? '/').exact}/`
  const problem = nameProblem(normalized)

  if (problem !== undefined) {
    throw new ErrConfiguration(
      errMessage(`Cannot serve "${root}": the prefix ${problem}`)
        .solutions('Write the prefix without that character, in Unicode NFC, such as "/assets"')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  return normalized
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production'
}

/** A URL the plugin registers, and what answers it. */
type RouteTarget =
  | {
      readonly kind: 'file'
      readonly file: PreparedFile
      readonly mount: PreparedMount
      /** The URL of the directory the file is the index of, ending in `/`: the route answers that directory. */
      readonly directory?: string
      /** Whether the file is a fingerprinted URL at the mount's root, not a file of the mount. */
      readonly alias?: true
      /**
       * Answers by `Accept` among these instead of `file`, which stays the stem's preferred file or the directory's
       * configured index.
       */
      readonly group?: NegotiatedGroup
    }
  | {
      readonly kind: 'directory'
      readonly files: Map<string, PreparedFile>
      readonly mount: PreparedMount
      readonly first: PreparedFile
      /** The URL of each index's directory, ending in `/`, by the key its index has in `files`. */
      readonly indexes: Map<string, string>
      /** The listing of each directory without an index, by its key as the wildcard captures it, without a slash. */
      readonly listings: Map<string, DirectoryEntry>
      /** Each group the route answers, by its key as the wildcard captures it. */
      readonly groups: Map<string, NegotiatedGroup>
    }
  | {
      /** A directory's listing, at the directory's own URL: the mount's root, or a top-level directory. */
      readonly kind: 'listing'
      readonly mount: PreparedMount
      readonly listing: DirectoryListing
      /** The directory's URL, ending in `/`. */
      readonly directory: string
    }
  | {
      /** A mount's `fallback`: its file answers a navigation under the prefix no other route claims. */
      readonly kind: 'fallback'
      readonly file: PreparedFile
      readonly mount: PreparedMount
    }
  | {
      /** A live mount's: it reads the disk for every URL under the prefix no other route claims. */
      readonly kind: 'live'
      readonly mount: PreparedMount
    }

/**
 * A listing a directory route answers with, and where it sends a request without the trailing slash: the directory's
 * URL while routes are planned, under the server's path once they are wired.
 */
interface DirectoryEntry {
  readonly listing: DirectoryListing
  readonly location: string
  readonly renderer: ListingRenderer
  readonly cacheControl: string
}

/** A URL the plugin claims, and the path under its mount that answers it: `''` for a live mount's root. */
interface Claim {
  readonly mount: PreparedMount
  readonly path: string
  /** Whether the path answers as its mount's fallback, at the mount's prefix. */
  readonly fallback: boolean
}

/** What answers one of the plugin's routes. */
type StaticHandler = (ctx: IContext) => FileResponder | IContext | Promise<FileResponder | IContext>

/** The router as the plugin models it, to ask which route answers a URL. */
type StaticMatcher = RouteMatcher<RouteTarget>

class StaticFiles implements HTTPPlugin {
  readonly #mounts: readonly PreparedMount[]
  readonly #log: StaticLog

  constructor(mounts: readonly PreparedMount[], log: StaticLog) {
    this.#mounts = mounts
    this.#log = log
  }

  register(context: HTTPSetupContext): void {
    const mounts = this.#mounts
    const log = this.#log
    const { server } = context
    // Where the plugin's routes start: what it mounts nests under it, so the URLs below are relative to it.
    const prefix = server.prefix
    // A URL the plugin answers, as a refusal names it: where the server serves it.
    const atServer = (url: string): string => `${prefix}${url}`

    const routes = routesOf(mounts, prefix !== '')
    // This registration's own routes, which its checks hold.
    const mine = Symbol('caffeine.static.route')
    // The server's path as a request spells it: the route syntax reads "::" as the ":" it matches.
    const literal = parseRoutePattern(prefix)
      .map(part => (part.kind === 'text' ? part.text : ''))
      .join('')
    const path = encodeURI(literal)
    // OpenAPI reads a brace in a path as a parameter.
    const braced = /[{}]/.test(literal)
    const served: ServedMounts = {
      mounts: mounts.map(mount => ({
        root: mount.root,
        files: mount.files,
        path,
        urls: new Map([...mount.aliases].map(([path, file]) => [file.path, encodeURI(`${mount.prefix}${path}`)])),
        live: mount.live,
      })),
    }

    context.server.onRoute(route => {
      // A second `staticFiles(...)` over the route adds its mounts: a static helper finds either by its root.
      const prior = route.options[kServedMounts]
      route.options[kServedMounts] = prior === undefined ? served : { mounts: [...prior.mounts, ...served.mounts] }
    })

    context.server.onReady(() => checkRoutes(server.matcher<RouteTarget>([]), mounts, routes, atServer))

    // One router per kind of route, made when a route needs it: a router has one config and one visibility.
    const routers = new Map<string, Router>()
    const location = locator(path)

    const names = routeNames([...routes.keys()], atServer)
    // What an error answers in, as the error handler negotiates it: every format it serves, none with a schema.
    const error: RouteResponse = {
      content: contentOf([...context.container.get(kErrorHandlingOptions).formats.values()].map(f => f.mediaType)),
    }

    for (const [url, target] of routes) {
      const { anonymous, openapi } = target.mount
      // OpenAPI reads `{name}` in a path as a parameter, and the generator refuses one the route does not declare.
      const documented = openapi && !(target.kind === 'file' && target.alias === true) && !braced && !/[{}]/.test(url)
      const atRoot = atServer(url) === '/' && context.server.basePath === ''
      const { handler, responses } = routeOf(target, url, location, atRoot, error)
      const chain = routerFor(routers, mine, anonymous, documented)
        .get(url)
        .name(names.get(url)!)
        .schema({ response: responses })

      if (documented) {
        chain.detail('http', { head: true })
      }

      chain.handler(handler)
    }

    context.server.mount(...routers.values())

    for (const mount of mounts) {
      log.info(
        {
          root: mount.root,
          prefix: mount.prefix,
          mode: mount.mode,
          files: mount.files.size,
          routed: mount.routed.length,
          variants: [...mount.files.values()].reduce((sum, file) => sum + file.variants.length, 0),
        },
        'Serving static files',
      )
    }
  }
}

/**
 * Checks, once every route is in, what the router's own rules say answers each file under a directory: a longer
 * wildcard between this registration's mounts ranks above the directory's wildcard and would answer the file under its
 * own gate. `matcher` is built with the server's own factory, which ranks routes as the server does.
 */
function checkRoutes(
  matcher: StaticMatcher,
  mounts: readonly PreparedMount[],
  routes: ReadonlyMap<string, RouteTarget>,
  atServer: (url: string) => string,
): void {
  for (const [url, target] of routes) {
    hold(matcher, 'GET', url, target)
    hold(matcher, 'HEAD', url, target)
  }

  for (const mount of mounts) {
    for (const file of mount.routed) {
      const url = mount.prefix + file.path

      if (routes.has(url) || answeredByMount(matcher, url, file.path.slice(file.path.indexOf('/') + 1))) {
        continue
      }

      const nested = nestedDirectory(matcher, url, mount, routes)

      throw nested === undefined
        ? new ErrStaticRouteConflict(atServer(url), describe(mount, file.path))
        : new ErrStaticRouteConflict(
            atServer(url),
            describe(mount, file.path),
            describe(nested.mount, pathOf(nested)),
            nested.kind === 'fallback',
          )
    }

    for (const group of mount.negotiated.values()) {
      const url = mount.prefix + group.path

      if (
        !group.routed ||
        routes.has(url) ||
        answeredByMount(matcher, url, group.path.slice(group.path.indexOf('/') + 1))
      ) {
        continue
      }

      throw new ErrStaticRouteConflict(atServer(url), describe(mount, group.representations[0]!.responder.file.path))
    }
  }
}

/** Adds a route to `matcher`, passing over a path it already holds: a second spelling of one of the plugin's routes. */
function hold(matcher: StaticMatcher, method: string, url: string, target: RouteTarget): void {
  try {
    matcher.add(method, url, undefined, target)
  } catch (err) {
    if (!(err instanceof ErrRouteConflict)) {
      throw err
    }
  }
}

/** Where a directory's URL under the server's path, `path`, sends a request without its trailing slash. */
function locator(path: string): (directory: string) => string {
  return directory => path + encodeURI(directory)
}

/** The router of `routers` for routes of one gate and one visibility, made on first use. */
function routerFor(routers: Map<string, Router>, mine: symbol, anonymous: boolean, documented: boolean): Router {
  const key = `${anonymous}:${documented}`
  let router = routers.get(key)

  if (router === undefined) {
    router = staticRouter(mine, documented)
    routers.set(key, router)

    if (anonymous) {
      router.config(accessControlExempt())
    }
  }

  return router
}

/** How each header static writes is described in a generated document. */
const HEADER_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'accept-ranges': 'Whether a range of the file may be asked for',
  'cache-control': 'How the answer may be cached',
  'content-encoding': 'How the body is compressed',
  'content-length': 'The size of the body',
  'content-range': 'The bytes sent, of the whole',
  etag: "The file's validator",
  'last-modified': 'When the file last changed',
  location: 'The URL with a trailing slash',
  vary: 'The request headers the answer depends on',
  'x-content-type-options': 'Keeps the client to the content type',
}

/** What a route serves: its files' media types and the headers each answer about them carries, and its listings' types. */
interface Served {
  readonly types: readonly string[]
  /** The types of the files a range can be taken of: those with bytes (an empty file answers a range whole). */
  readonly rangedTypes: readonly string[]
  /** Header names, `content-type` left out, of a 200, a 206 and a 304. */
  readonly headers: ReadonlySet<string>
  readonly rangeHeaders: ReadonlySet<string>
  readonly notModifiedHeaders: ReadonlySet<string>
  readonly listings: readonly string[]
  /** Whether a file a range can be taken of is one that `Vary` is written before (negotiation or a fallback). */
  readonly varies: boolean
}

/** `names` as response headers, each described when static knows it. */
function headersOf(names: Iterable<string>): Record<string, RouteResponseHeader> {
  return Object.fromEntries(
    [...new Set(names)].map(name => [
      name,
      Object.hasOwn(HEADER_DESCRIPTIONS, name) ? { description: HEADER_DESCRIPTIONS[name] } : {},
    ]),
  )
}

function typeOf(file: PreparedFile): string {
  return file.identity.headers['content-type']!
}

/** One `{}` per distinct media type essence, the first spelling of each, in the order first seen. */
function contentOf(types: readonly string[]): Record<string, RouteResponseContent> {
  const content: Record<string, RouteResponseContent> = {}
  const seen = new Set<string>()

  for (const type of types) {
    const essence = mediaTypeEssence(type)

    if (!seen.has(essence)) {
      seen.add(essence)
      content[type] = {}
    }
  }

  return content
}

/**
 * What serving `files` answers: a 200 carries the headers of each one's identity and variants
 * (`Representation.headers`), a 206 those of the non-empty identities, which a range always takes, plus
 * `content-range`, a 304 those of `Representation.notModified`; each adds `cache-control`, and `vary` when any of
 * `files` is in `varying` (negotiation or a fallback writes it before answering that file).
 */
function servedOf(
  files: readonly PreparedFile[],
  listings: readonly string[],
  varying: ReadonlySet<PreparedFile>,
): Served {
  const names = (representations: readonly Representation[], from: 'headers' | 'notModified') =>
    representations.flatMap(representation => Object.keys(representation[from])).filter(name => name !== 'content-type')
  const ranged = files.filter(file => file.identity.size > 0)
  const extra = varying.size > 0 ? ['cache-control', 'vary'] : ['cache-control']

  return {
    types: files.map(typeOf),
    rangedTypes: ranged.map(typeOf),
    headers: new Set([
      ...names(
        files.flatMap(file => [file.identity, ...file.variants]),
        'headers',
      ),
      ...extra,
    ]),
    rangeHeaders: new Set([
      ...names(
        ranged.map(file => file.identity),
        'headers',
      ),
      'content-range',
      ...extra,
    ]),
    notModifiedHeaders: new Set([
      ...names(
        files.flatMap(file => [file.identity, ...file.variants]),
        'notModified',
      ),
      ...extra,
    ]),
    listings,
    varies: ranged.some(file => varying.has(file)),
  }
}

/**
 * What a live mount serves under `types` (`[]` when it serves no file there): a 200 and a 206 carry
 * `representationOf`'s identity headers (`content-length`, `etag`, `last-modified`, `x-content-type-options`,
 * `accept-ranges`, `vary`; `static/serve.ts:181-197`) and `cache-control`, a 206 also `content-range`, a 304 `etag`,
 * `last-modified`, `vary`, `cache-control`; `rangedTypes` is `types`.
 */
function liveServed(types: readonly string[], listings: readonly string[]): Served {
  const identity = [
    'content-length',
    'etag',
    'last-modified',
    'x-content-type-options',
    'accept-ranges',
    'vary',
    'cache-control',
  ]

  const serving = types.length > 0

  return {
    types,
    rangedTypes: types,
    headers: new Set(serving ? identity : []),
    rangeHeaders: new Set(serving ? [...identity, 'content-range'] : []),
    notModifiedHeaders: new Set(serving ? ['etag', 'last-modified', 'vary', 'cache-control'] : []),
    listings,
    varies: false,
  }
}

/** The statuses of serving: a 200 when anything is served, 304 and 412 when files are, 206 and 416 when ranges are. */
function servedResponses(served: Served, error: RouteResponse): Record<number, RouteResponse> {
  const { types, rangedTypes, listings } = served
  const responses: Record<number, RouteResponse> = {}

  if (types.length > 0 || listings.length > 0) {
    responses[200] = {
      headers: headersOf([
        ...served.headers,
        ...(listings.length > 0 ? ['cache-control', 'x-content-type-options'] : []),
      ]),
      content: contentOf([...types, ...listings]),
    }
  }

  if (types.length > 0) {
    responses[304] = { headers: headersOf(served.notModifiedHeaders) }
    responses[412] = error
  }

  if (rangedTypes.length > 0) {
    responses[206] = { headers: headersOf(served.rangeHeaders), content: contentOf(rangedTypes) }
    responses[416] = { headers: headersOf(['content-range', ...(served.varies ? ['vary'] : [])]) }
  }

  return responses
}

/** `error` with the `Vary` static writes before it is answered, as negotiation and a fallback do. */
function varied(error: RouteResponse): RouteResponse {
  return { ...error, headers: headersOf(['vary']) }
}

const MOVED: RouteResponse = {
  description: 'Redirects to the URL with a trailing slash',
  headers: headersOf(['location', 'cache-control']),
}

/**
 * The name of each route, by its URL: its URL under the server's path in letters, digits and `_`, `*` read as `all`
 * and the root as `index`; where it, or its HEAD's `_head`, reads like another's, 8 hex characters of its URL's
 * SHA-256, then a count, keep it apart.
 */
function routeNames(urls: readonly string[], atServer: (url: string) => string): Map<string, string> {
  const plain = (url: string): string =>
    atServer(url)
      .split('/')
      .map(segment => (segment === '*' ? 'all' : segment.replaceAll(/[^A-Za-z0-9]+/g, '_').replaceAll(/^_|_$/g, '')))
      .filter(segment => segment !== '')
      .join('_') || 'index'
  const plains = new Map(urls.map(url => [url, plain(url)]))
  const owners = new Map<string, number>()

  for (const name of plains.values()) {
    for (const used of [name, `${name}_head`]) {
      owners.set(used, (owners.get(used) ?? 0) + 1)
    }
  }

  const names = new Map<string, string>()
  const taken = new Set<string>()
  const clashing: string[] = []

  for (const [url, name] of plains) {
    if (owners.get(name) === 1 && owners.get(`${name}_head`) === 1) {
      names.set(url, name)
      taken.add(name)
      taken.add(`${name}_head`)
    } else {
      clashing.push(url)
    }
  }

  for (const url of clashing.toSorted((a, b) => a.localeCompare(b))) {
    const hex = createHash('sha256').update(atServer(url)).digest('hex').slice(0, 8)
    const base = `${plains.get(url)}_${hex}`
    let name = base

    for (let count = 2; taken.has(name) || taken.has(`${name}_head`); count++) {
      name = `${base}_${count}`
    }

    names.set(url, name)
    taken.add(name)
    taken.add(`${name}_head`)
  }

  return names
}

/** What answers `target`'s route, and what it answers with, by status. */
function routeOf(
  target: RouteTarget,
  url: string,
  location: (directory: string) => string,
  atRoot: boolean,
  error: RouteResponse,
): { readonly handler: StaticHandler; readonly responses: Record<number, RouteResponse> } {
  const redirects = target.mount.trailingSlash.directory === 'redirect' && !atRoot

  switch (target.kind) {
    case 'file': {
      const { group } = target
      const files = group === undefined ? [target.file] : group.representations.map(r => r.responder.file)
      // Negotiation writes `Vary` before a refusal; a 404 and a redirect are answered before it.
      const refusal = group === undefined ? error : varied(error)
      const responses = servedResponses(servedOf(files, [], new Set(group === undefined ? [] : files)), refusal)

      if (target.directory === undefined && target.mount.trailingSlash.file === 'not-found') {
        responses[404] = error
      }

      if (target.directory !== undefined && redirects) {
        responses[301] = MOVED
      }

      if (group?.unmatched === 'not-acceptable') {
        responses[406] = refusal
      }

      return {
        handler: fileHandler(
          target.file,
          target.directory === undefined ? undefined : location(target.directory),
          target.group,
          target.mount.trailingSlash,
        ),
        responses,
      }
    }
    case 'directory': {
      const groups = [...target.groups.values()]
      const files = [
        ...target.files.values(),
        ...groups.flatMap(group => group.representations.map(r => r.responder.file)),
      ]
      const listings = [...target.listings.values()].map(entry => entry.renderer.type)
      // A negotiated file's refusals carry the `Vary` negotiation writes; a miss is answered before it.
      const responses = servedResponses(
        servedOf(files, listings, new Set(groups.flatMap(group => group.representations.map(r => r.responder.file)))),
        groups.length > 0 ? varied(error) : error,
      )

      responses[404] = error

      if (redirects && (target.indexes.size > 0 || target.listings.size > 0)) {
        responses[301] = MOVED
      }

      if (groups.some(group => group.unmatched === 'not-acceptable')) {
        responses[406] = varied(error)
      }

      return {
        handler: directoryHandler(
          target.files,
          new Map([...target.indexes].map(([lookup, directory]) => [lookup, location(directory)])),
          new Map(
            [...target.listings].map(([lookup, entry]) => [lookup, { ...entry, location: location(entry.location) }]),
          ),
          target.groups,
          target.mount.trailingSlash,
        ),
        responses,
      }
    }
    case 'listing': {
      const responses = servedResponses(servedOf([], [target.mount.listing!.type], new Set()), error)

      if (redirects) {
        responses[301] = MOVED
      }

      return { handler: listingHandler(target, location(target.directory)), responses }
    }
    case 'live': {
      const { mount } = target
      const listings = mount.listing === undefined ? [] : [mount.listing.type]
      const wildcard = url.endsWith('*')
      // The index a directory answers with: the wildcard cannot tell which directories hold one, so it assumes any may.
      const index = wildcard
        ? mount.index !== false && pathServed(`a/${mount.index}`, { dotfiles: mount.dotfiles, exclude: [] }) === 'serve'
        : mount.index !== false && pathServed(mount.index, mount) === 'serve'
      const types = wildcard
        ? ['*/*']
        : index
          ? [contentTypeOf(mount.index as string)?.type ?? 'application/octet-stream']
          : []
      const responses = servedResponses(liveServed(types, listings), error)

      responses[404] = error
      responses[403] = error

      if (redirects && (index || listings.length > 0)) {
        responses[301] = MOVED
      }

      return { handler: liveHandler(mount, location), responses }
    }
    case 'fallback':
      return {
        handler: fallbackHandler(target.file, target.mount),
        // The fallback writes `Vary` before it answers anything, its miss included.
        responses: {
          ...servedResponses(servedOf([target.file], [], new Set([target.file])), varied(error)),
          404: varied(error),
        },
      }
  }
}

/**
 * A router for the plugin's routes, marked as the plugin's and, unless `documented`, kept out of a generated document.
 */
function staticRouter(mine: symbol, documented: boolean): Router {
  const router = new Router().name('Static')

  return (documented ? router : router.detail('http', { internal: true })).config({ staticRoute: mine })
}

/** The parameters of the route `matcher` hands `url` to, or `undefined` for none or a spelling it cannot decode. */
function paramsOf(matcher: StaticMatcher, method: string, url: string): Record<string, string | undefined> | undefined {
  try {
    return matcher.match(method, url, undefined)?.params
  } catch {
    return undefined
  }
}

/**
 * The directory or fallback route of another mount that the router hands `url` to, if one does: only to name its file
 * in the error, since the router has already said the URL is not the mount's.
 */
function nestedDirectory(
  matcher: StaticMatcher,
  url: string,
  mount: PreparedMount,
  routes: ReadonlyMap<string, RouteTarget>,
): RouteTarget | undefined {
  const params = paramsOf(matcher, 'GET', asRequested(url))
  const star = params?.['*']

  if (star === undefined || !url.endsWith(star)) {
    return undefined
  }

  const taken = url.slice(0, url.length - star.length)

  for (const [other, target] of routes) {
    if (target.kind !== 'file' && target.kind !== 'listing' && target.mount !== mount && other.slice(0, -1) === taken) {
      return target
    }
  }

  return undefined
}

/**
 * Whether the router hands a GET and a HEAD at `url` to the directory route that serves `rest`, the file's path under
 * its directory, rather than to another route.
 */
function answeredByMount(matcher: StaticMatcher, url: string, rest: string): boolean {
  // As a request for the file reads it (`ctx.req.path`).
  const sent = asRequested(url)

  return ['GET', 'HEAD'].every(method => {
    const params = paramsOf(matcher, method, sent)

    return params !== undefined && Object.keys(params).length === 1 && params['*'] === rest
  })
}

/**
 * The routes every mount registers, checked for two files answering one URL as the router would match it: a file at a
 * mount's root, the index at a mount's root and the index of a top-level directory have their own route, and each
 * directory under the root one route answering from its files, the URLs of deeper indexes included, and a mount's
 * fallback the wildcard at its prefix and the prefix itself where its own index does not answer it, and each routed
 * file's fingerprinted URL.
 *
 * @param nested - Whether the routes start under a router's or a controller's path, not at the server's root
 */
function routesOf(mounts: readonly PreparedMount[], nested: boolean): Map<string, RouteTarget> {
  const plan: RoutePlan = { routes: new Map(), claimed: new Map(), nested }

  for (const mount of mounts) {
    if (mount.live) {
      liveRoutes(plan, mount)
      continue
    }

    fileRoutes(plan, mount)
    negotiatedRoutes(plan, mount)
    aliasRoutes(plan, mount)
    listingRoutes(plan, mount)
    fallbackRoutes(plan, mount)
  }

  shadowed(plan.routes)

  return plan.routes
}

/** The routes {@link routesOf} plans, the URLs claimed so far, and whether they start under a router's path. */
interface RoutePlan {
  readonly routes: Map<string, RouteTarget>
  readonly claimed: Map<string, Claim>
  readonly nested: boolean
}

/** Claims `url` for `path` of `mount`, refusing a URL another file already answers as the router would match it. */
function claim(plan: RoutePlan, url: string, mount: PreparedMount, path: string, fallback = false): void {
  const normalized = normalizeRoutePath(url)
  const held = plan.claimed.get(normalized)

  if (held === undefined) {
    plan.claimed.set(normalized, { mount, path, fallback })
    return
  }

  if (held.mount.live) {
    throw liveShadowed(held.mount, mount, path, url)
  }

  if (mount.live) {
    throw liveShadowed(mount, held.mount, held.path, url)
  }

  throw new ErrStaticRouteConflict(
    url,
    describe(held.mount, held.path),
    describe(mount, path),
    held.fallback || fallback,
  )
}

/** A live mount's routes: one wildcard under the prefix, and the prefix itself where the wildcard misses it. */
function liveRoutes(plan: RoutePlan, mount: PreparedMount): void {
  const url = `${mount.prefix}*`
  const held = plan.routes.get(url)

  // Another mount's directory route or fallback at the same wildcard: claims hold files, not wildcards.
  if (held !== undefined) {
    throw liveShadowed(mount, held.mount, pathOf(held), url)
  }

  claim(plan, url, mount, '')
  plan.routes.set(url, { kind: 'live', mount })

  if (plan.nested || mount.prefix !== '/') {
    const root = normalizeRoutePath(mount.prefix)
    claim(plan, root, mount, '')
    plan.routes.set(root, { kind: 'live', mount })
  }
}

/** Each routed file's route: its own at the mount's root, its top-level directory's below, and its index's. */
function fileRoutes(plan: RoutePlan, mount: PreparedMount): void {
  for (const file of mount.routed) {
    claim(plan, mount.prefix + file.path, mount, file.path)

    const slash = file.path.indexOf('/')
    const route = slash === -1 ? undefined : directoryRoute(plan.routes, mount, file.path, file, slash)

    if (slash === -1) {
      plan.routes.set(mount.prefix + file.path, { kind: 'file', file, mount })
    }

    if (mount.index !== false && posix.basename(file.path) === mount.index) {
      indexRoute(plan, mount, file, slash, route)
    }
  }
}

/** Each group's URL: its path without the extension, routed as a file at the same place would be. */
function negotiatedRoutes(plan: RoutePlan, mount: PreparedMount): void {
  for (const group of mount.negotiated.values()) {
    if (!group.routed) {
      continue
    }

    const url = mount.prefix + group.path
    const preferred = group.representations[0]!.responder.file
    claim(plan, url, mount, preferred.path)

    const slash = group.path.indexOf('/')
    if (slash === -1) {
      plan.routes.set(url, { kind: 'file', file: preferred, mount, group })
    } else {
      directoryRoute(plan.routes, mount, group.path, preferred, slash).groups.set(group.path.slice(slash + 1), group)
    }
  }
}

/** The route of an index's directory, or its entry in the directory route `route` that captures it. */
function indexRoute(
  plan: RoutePlan,
  mount: PreparedMount,
  file: PreparedFile,
  slash: number,
  route: (RouteTarget & { kind: 'directory' }) | undefined,
): void {
  const directory = indexURL(mount, file)
  const group = groupOf(mount.negotiated, file)
  claim(plan, directory, mount, file.path)

  // The index's directory as its top-level directory's wildcard captures it: `''` at the mount's root and directly in
  // a top-level directory, whose URL is then a route of its own.
  const capture = directory.slice(mount.prefix.length + slash + 1)
  if (capture === '') {
    plan.routes.set(normalizeRoutePath(directory), { kind: 'file', file, mount, directory, group })
    return
  }

  // Without its trailing slash, as the wildcard reaches it.
  const lookup = capture.slice(0, -1)
  route!.files.set(lookup, file)
  route!.indexes.set(lookup, directory)

  if (group !== undefined) {
    route!.groups.set(lookup, group)
  }
}

/** Each routed file's fingerprinted URL, routed as a file at the same place would be. */
function aliasRoutes(plan: RoutePlan, mount: PreparedMount): void {
  for (const [path, file] of mount.aliases) {
    const url = mount.prefix + path
    claim(plan, url, mount, file.path)

    const slash = path.indexOf('/')
    if (slash === -1) {
      plan.routes.set(url, { kind: 'file', file, mount, alias: true })
    } else {
      directoryRoute(plan.routes, mount, path, file, slash)
    }
  }
}

/**
 * Each listing, which answers a directory without an index as an index would: at the directory's own URL at the
 * mount's root and directly in a top-level directory, through that directory's wildcard deeper.
 */
function listingRoutes(plan: RoutePlan, mount: PreparedMount): void {
  for (const [path, listing] of mount.listings) {
    const directory = mount.prefix + path
    claim(plan, directory, mount, path)

    const slash = path.indexOf('/')
    const capture = path.slice(slash + 1)
    if (capture === '') {
      plan.routes.set(normalizeRoutePath(directory), { kind: 'listing', mount, listing, directory })
      continue
    }

    // The top-level directory's route: a listed directory holds a routed file, which created it.
    const route = plan.routes.get(`${mount.prefix}${path.slice(0, slash)}/*`)

    if (route?.kind !== 'directory') {
      throw new Error(`unreachable: no directory route holds "${path}"`)
    }

    // Without its trailing slash, as the wildcard reaches it.
    route.listings.set(capture.slice(0, -1), {
      listing,
      location: directory,
      renderer: mount.listing!,
      cacheControl: mount.listingCacheControl,
    })
  }
}

/** A mount's fallback: the wildcard at its prefix, and the prefix itself where the wildcard misses it. */
function fallbackRoutes(plan: RoutePlan, mount: PreparedMount): void {
  if (mount.fallback === undefined) {
    return
  }

  const url = `${mount.prefix}*`
  const held = plan.routes.get(url)

  if (held?.kind === 'live') {
    throw liveShadowed(held.mount, mount, mount.fallback.path, url)
  }

  if (held !== undefined) {
    throw new ErrStaticRouteConflict(
      url,
      describe(held.mount, pathOf(held)),
      describe(mount, mount.fallback.path),
      true,
    )
  }

  plan.routes.set(url, { kind: 'fallback', file: mount.fallback, mount })

  // The router reads the prefix itself without its trailing slash, which the wildcard misses everywhere but at the
  // server's root: unless the mount's own index answers there, the fallback does, and claims it as a file would.
  const root = normalizeRoutePath(mount.prefix)
  if ((plan.nested || mount.prefix !== '/') && plan.routes.get(root)?.mount !== mount) {
    claim(plan, root, mount, mount.fallback.path, true)
    plan.routes.set(root, { kind: 'fallback', file: mount.fallback, mount })
  }
}

/**
 * Refuses a live mount another mount's route would answer for: a route under the live prefix, or a wildcard the live
 * prefix lies under, `404`s what it does not serve, so the live mount's files there could never be reached.
 */
function shadowed(routes: ReadonlyMap<string, RouteTarget>): void {
  for (const [url, target] of routes) {
    if (target.kind !== 'live' || !url.endsWith('*')) {
      continue
    }

    const live = target.mount

    for (const [other, held] of routes) {
      if (
        held.mount !== live &&
        (other.startsWith(live.prefix) || (other.endsWith('*') && live.prefix.startsWith(other.slice(0, -1))))
      ) {
        throw liveShadowed(live, held.mount, pathOf(held), other)
      }
    }
  }
}

/** The refusal of a live mount whose files the route of `other` at `url`, for `path`, would keep from being reached. */
function liveShadowed(live: PreparedMount, other: PreparedMount, path: string, url: string): ErrConfiguration {
  return new ErrConfiguration(
    errMessage(`Cannot serve "${live.root}" in live mode: "${describe(other, path)}" answers "${url}" under its prefix`)
      .solutions(
        "Serve the live mount under a prefix no other mount's files use",
        "Move the other mount's files out of the live prefix",
      )
      .reference('@caffeinejs/http', ErrConfiguration)
      .build(),
  )
}

/** Files `file` under its top-level directory's route, creating it: the route, which answers from its files. */
function directoryRoute(
  routes: Map<string, RouteTarget>,
  mount: PreparedMount,
  path: string,
  file: PreparedFile,
  slash: number,
): RouteTarget & { kind: 'directory' } {
  const url = `${mount.prefix}${path.slice(0, slash)}/*`
  const lookup = path.slice(slash + 1)
  const route = routes.get(url)

  if (route === undefined) {
    const created = {
      kind: 'directory',
      files: new Map([[lookup, file]]),
      mount,
      first: file,
      indexes: new Map(),
      listings: new Map(),
      groups: new Map(),
    } as const
    routes.set(url, created)
    return created
  }

  if (route.kind === 'live') {
    throw liveShadowed(route.mount, mount, file.path, url)
  }

  if (
    route.kind === 'directory' &&
    route.mount.anonymous === mount.anonymous &&
    route.mount.openapi === mount.openapi &&
    route.mount.trailingSlash.file === mount.trailingSlash.file &&
    route.mount.trailingSlash.directory === mount.trailingSlash.directory
  ) {
    route.files.set(lookup, file)
    return route
  }

  // One route has one config: mounts that disagree on `anonymous`, `openapi` or `trailingSlash` cannot share a
  // directory, and a fallback at the directory's URL is another route.
  throw new ErrStaticRouteConflict(
    url,
    describe(route.mount, pathOf(route)),
    describe(mount, file.path),
    route.kind === 'fallback',
  )
}

/** The directory URL an index file answers at. */
function indexURL(mount: PreparedMount, file: PreparedFile): string {
  return mount.prefix + file.path.slice(0, file.path.length - posix.basename(file.path).length)
}

/** The path under its mount of what a route answers with: a file's, or `''`, the root, for a live mount's. */
function pathOf(target: RouteTarget): string {
  switch (target.kind) {
    case 'directory':
      return target.first.path
    case 'live':
      return ''
    case 'listing':
      return target.listing.path
    default:
      return target.file.path
  }
}

/** A file as a start-up error names it: its path from the working directory. */
function describe(mount: PreparedMount, path: string): string {
  return relative(process.cwd(), join(mount.root, path)).replaceAll('\\', '/')
}

/**
 * The handler of a file's route, or of a group's, which answers by `Accept`. A file asked for with a trailing slash
 * is a `404` when `trailingSlash.file` is `'not-found'`. An index given its directory's `location` sends a request
 * without the trailing slash there, so the page's relative URLs resolve against the directory, unless
 * `trailingSlash.directory` is `'serve'`.
 */
function fileHandler(
  file: PreparedFile,
  location: string | undefined,
  group: NegotiatedGroup | undefined,
  trailingSlash: Required<TrailingSlash>,
): (ctx: IContext) => FileResponder | IContext {
  // A responder holds nothing of a request: one serves every request for the file.
  const responder = new FileResponder(file, 'route')
  const answer = (ctx: IContext): FileResponder => (group === undefined ? responder : negotiated(ctx, group))

  if (location === undefined) {
    return trailingSlash.file === 'not-found'
      ? ctx => {
          if (!unslashed(ctx)) {
            throw notFound(ctx)
          }
          return answer(ctx)
        }
      : answer
  }

  return trailingSlash.directory === 'serve'
    ? answer
    : ctx => (unslashed(ctx) ? toDirectory(ctx, location, file.cacheControl.route) : answer(ctx))
}

/** Whether `name` is one of `files` with a fingerprint before its extension, as `fingerprinted` writes it. */
function stale(name: string | undefined, files: ReadonlySet<string>): boolean {
  const match = name === undefined ? null : FINGERPRINTED.exec(name)

  return match !== null && files.has(`${match[1]}${match[2] ?? ''}`)
}

function directoryHandler(
  files: ReadonlyMap<string, PreparedFile>,
  indexes: ReadonlyMap<string, string>,
  listings: ReadonlyMap<string, DirectoryEntry>,
  groups: ReadonlyMap<string, NegotiatedGroup>,
  trailingSlash: Required<TrailingSlash>,
): (ctx: IContext) => FileResponder | IContext {
  // One responder per file, built on its first request: it holds nothing of a request.
  const responders = new Map<PreparedFile, FileResponder>()

  return ctx => {
    // What the router matched before the request's path ends in the file's URL as written is the scope's.
    const lookup = ctx.req.param('*')
    const entry = lookup === undefined ? undefined : listings.get(lookup)

    if (entry !== undefined && !escaped(ctx, lookup!)) {
      return unslashed(ctx) && trailingSlash.directory !== 'serve'
        ? toDirectory(ctx, entry.location, entry.cacheControl)
        : sendListing(ctx, entry.listing, entry.renderer, entry.cacheControl)
    }

    const file = lookup === undefined ? undefined : files.get(lookup)

    if (file === undefined || escaped(ctx, lookup!)) {
      throw notFound(ctx)
    }

    const location = indexes.get(lookup!)
    if (location !== undefined && unslashed(ctx) && trailingSlash.directory !== 'serve') {
      return toDirectory(ctx, location, file.cacheControl.route)
    }

    if (location === undefined && !unslashed(ctx) && trailingSlash.file === 'not-found') {
      throw notFound(ctx)
    }

    const group = groups.get(lookup!)
    if (group !== undefined) {
      return negotiated(ctx, group)
    }

    let responder = responders.get(file)
    if (responder === undefined) {
      responder = new FileResponder(file, 'route')
      responders.set(file, responder)
    }

    return responder
  }
}

/**
 * The handler of a listing's own route: the listing, or without the trailing slash a redirect to it unless
 * `trailingSlash.directory` is `'serve'`.
 */
function listingHandler(target: RouteTarget & { kind: 'listing' }, location: string): (ctx: IContext) => IContext {
  const { listing, mount } = target

  return ctx =>
    unslashed(ctx) && mount.trailingSlash.directory !== 'serve'
      ? toDirectory(ctx, location, mount.listingCacheControl)
      : sendListing(ctx, listing, mount.listing!, mount.listingCacheControl)
}

/**
 * The handler of a mount's fallback: the file for a browser navigation, and a 404 for anything else, a missing
 * file and a stale fingerprint of one of the mount's root files included. Both answers name in `Vary` the headers
 * that chose them.
 */
function fallbackHandler(file: PreparedFile, mount: PreparedMount): (ctx: IContext) => FileResponder {
  // A responder holds nothing of a request: one serves every request for the file.
  const responder = new FileResponder(file, 'route')
  // The mount's root files: a fingerprint of one of them under the fallback is stale, since the current one has its
  // own route.
  const roots = new Set(mount.routed.filter(({ path }) => !path.includes('/')).map(({ path }) => path))

  return ctx => {
    appendVary(ctx, NAVIGATION_HEADERS)

    if (stale(ctx.req.param('*'), roots) || !isDocumentRequest(ctx)) {
      throw notFound(ctx)
    }

    return responder
  }
}
