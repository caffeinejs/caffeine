import { validateHeaderName, validateHeaderValue } from 'node:http'
import { join, posix, relative } from 'node:path'

import {
  accessControlExempt,
  appendVary,
  ErrConfiguration,
  ErrHTTPNotFound,
  ErrRouteConflict,
  literalPrefix,
  normalizeRoutePath,
  parseRoutePattern,
  Router,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
  type IContext,
  type RouteMatcher,
  type RoutePatternPart,
} from '@caffeinejs/http'
import { Day, Second, formatDuration, truncate } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { StaticBuilder, kBuild } from './builder.js'
import type { MountOptions, ResolvedMount } from './config.js'
import { ErrStaticRouteConflict, ErrStaticScanInProduction } from './errors.js'
import { base64URL, nameProblem, type ManifestFile, type StaticManifest } from './manifest/manifest.js'
import { readManifest } from './manifest/read.js'
import { readFileEntry, scan } from './scan/scan.js'
import { FileResponder, prepareFile, rootOnDisk, type FilePolicy, type PreparedFile } from './serve.js'
import { isDocumentRequest } from './spa.js'

/** Authors static file serving through {@link StaticBuilder}. */
export type StaticConfigurer<C = unknown> = HTTPPluginConfigurer<StaticBuilder, C>

/** One mount as a static helper finds it: its root as `.serve(...)` resolved it, and every file it lists. */
export interface ServedMount {
  readonly root: string
  readonly files: ReadonlyMap<string, PreparedFile>
  /** The path `staticFiles(...)` is installed under, as the route syntax reads it: a parameter's value is the request's. */
  readonly path: readonly RoutePatternPart[]
  /** Each routed file's fingerprinted URL under {@link path}, percent-encoded, by its manifest key. */
  readonly urls: ReadonlyMap<string, string>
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
interface PreparedMount extends Omit<ServedMount, 'path' | 'urls'> {
  readonly prefix: string
  readonly anonymous: boolean
  readonly index: string | false
  /** The file `fallback` names, which answers a navigation under the prefix no route claims. */
  readonly fallback: PreparedFile | undefined
  readonly mode: 'manifest' | 'scan'
  /** The files registered as routes: every file `unrouted` does not match. */
  readonly routed: readonly PreparedFile[]
  /** Each routed file's fingerprinted URL path under the mount, and the file answering it, cached as immutable. */
  readonly aliases: ReadonlyMap<string, PreparedFile>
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
 * the files it lists and nothing else, every header computed at start-up: a request reads no file system metadata.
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
 * Install it once where it serves: on the application or a listener it serves at the server's paths, on a router or a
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

  const { policy, aliasCacheControl } = policyOf(root, options)
  const prefix = prefixOf(root, options.prefix)
  const manifest = mode === 'scan' ? await scanned(root) : await readManifest(root)
  const disk = rootOnDisk(root)
  const files = new Map<string, PreparedFile>()
  const prepared = Object.entries(manifest.files).map(([path, entry]) => prepareFile(disk, path, entry, policy))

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
  const routed = unrouted.includes('**')
    ? []
    : prepared.filter(file => !unrouted.some(glob => posix.matchesGlob(file.path, glob)))

  return {
    root,
    files,
    prefix,
    anonymous: options.anonymous === true,
    index: options.index ?? 'index.html',
    fallback,
    mode,
    routed,
    aliases: new Map(
      routed.map(file => [
        fingerprinted(file.path, file.hash),
        { ...file, cacheControl: { route: aliasCacheControl, sendFile: file.cacheControl.sendFile } },
      ]),
    ),
  }
}

/** `path` with the first 10 characters of its hash before its extension: `logo.png` → `logo.Ab12-Cd_34.png`. */
function fingerprinted(path: string, hash: string): string {
  const ext = posix.extname(path)
  return `${path.slice(0, path.length - ext.length)}.${base64URL(hash).slice(0, 10)}${ext}`
}

/** The manifest a scan of `root` makes, every file hashed and none with variants. */
async function scanned(root: string): Promise<StaticManifest> {
  const { files } = await scan(root)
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
  const directive = (path: string) =>
    immutable.some(glob => posix.matchesGlob(path, glob)) ? immutableDirective : cacheControl.trim()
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
  file: ManifestFile,
  headers: MountOptions['headers'],
): Readonly<Record<string, string>> | undefined {
  const given = headers?.(file, path)

  if (given === undefined) {
    return undefined
  }

  const lowered: Record<string, string> = {}

  for (const [name, value] of Object.entries(given)) {
    const key = name.toLowerCase()

    // A Fastify reply keeps its headers in a plain object, where that name sets the prototype: it would never be sent.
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
    }
  | {
      readonly kind: 'directory'
      readonly files: Map<string, PreparedFile>
      readonly mount: PreparedMount
      readonly first: PreparedFile
      /** The URL of each index's directory, ending in `/`, by the key its index has in `files`. */
      readonly indexes: Map<string, string>
    }
  | {
      /** A mount's `fallback`: its file answers a navigation under the prefix no other route claims. */
      readonly kind: 'fallback'
      readonly file: PreparedFile
      readonly mount: PreparedMount
    }

/** A URL the plugin claims, and the file that answers it. */
interface Claim {
  readonly mount: PreparedMount
  readonly file: PreparedFile
  /** Whether the file answers as its mount's fallback, at the mount's prefix. */
  readonly fallback: boolean
}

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
    // Where the browser is sent for an index's directory, as a request for it spells it: the server's path read as
    // the route syntax reads it, so "::" is the ":" it matches.
    const parts = parseRoutePattern(prefix)
    const literal = parts.map(part => (part.kind === 'text' ? part.text : '')).join('')
    const served: ServedMounts = {
      mounts: mounts.map(mount => ({
        root: mount.root,
        files: mount.files,
        path: parts,
        urls: new Map([...mount.aliases].map(([path, file]) => [file.path, encodeURI(`${mount.prefix}${path}`)])),
      })),
    }

    context.server.hook('onRoute', route => {
      // A second `staticFiles(...)` over the route adds its mounts: a static helper finds either by its root.
      const prior = route.options[kServedMounts]
      route.options[kServedMounts] = prior === undefined ? served : { mounts: [...prior.mounts, ...served.mounts] }
    })

    // Once every route is in, the router's own rules say what answers each file under a directory: a longer wildcard
    // between this registration's mounts ranks above the directory's wildcard and would answer the file under its
    // own gate. Asked of a matcher built with the server's own factory, which ranks routes as the server does.
    context.server.hook('onReady', () => {
      const matcher: StaticMatcher = server.matcher<RouteTarget>([])
      const hold = (method: string, url: string, store: RouteTarget) => {
        try {
          matcher.add(method, url, undefined, store)
        } catch (err) {
          // A path already held answers the same: a second spelling of one of the registration's routes.
          if (!(err instanceof ErrRouteConflict)) {
            throw err
          }
        }
      }

      for (const [url, target] of routes) {
        for (const method of ['GET', 'HEAD']) {
          hold(method, url, target)
        }
      }

      for (const mount of mounts) {
        for (const file of mount.routed) {
          const url = mount.prefix + file.path

          if (!routes.has(url) && !answeredByMount(matcher, url, file.path.slice(file.path.indexOf('/') + 1))) {
            const nested = nestedDirectory(matcher, url, mount, routes)

            throw nested === undefined
              ? new ErrStaticRouteConflict(atServer(url), describe(mount, file))
              : new ErrStaticRouteConflict(
                  atServer(url),
                  describe(mount, file),
                  describe(nested.mount, firstOf(nested)),
                  nested.kind === 'fallback',
                )
          }
        }
      }
    })

    const open = staticRouter(mine).config(accessControlExempt())
    const guarded = staticRouter(mine)
    const mounted = new Set<Router>()
    let n = 0

    const location = (directory: string): string => encodeURI(`${literal}${directory}`)

    for (const [url, target] of routes) {
      const into = target.mount.anonymous ? open : guarded
      mounted.add(into)
      into
        .get(url)
        .name(`static_${n++}`)
        .handler(
          target.kind === 'file'
            ? fileHandler(target.file, target.directory === undefined ? undefined : location(target.directory))
            : target.kind === 'directory'
              ? directoryHandler(
                  target.files,
                  new Map([...target.indexes].map(([lookup, directory]) => [lookup, location(directory)])),
                )
              : fallbackHandler(target.file, target.mount),
        )
    }

    context.server.mount(...mounted)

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

/** A router for the plugin's routes: kept out of a generated document, and marked as the plugin's. */
function staticRouter(mine: symbol): Router {
  return new Router().detail('http', { internal: true }).config({ staticRoute: mine })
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
    if (target.kind !== 'file' && target.mount !== mount && other.slice(0, -1) === taken) {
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
  const claimed = new Map<string, Claim>()
  const claim = (url: string, mount: PreparedMount, file: PreparedFile, fallback = false) => {
    const normalized = normalizeRoutePath(url)
    const held = claimed.get(normalized)

    if (held !== undefined) {
      throw new ErrStaticRouteConflict(
        url,
        describe(held.mount, held.file),
        describe(mount, file),
        held.fallback || fallback,
      )
    }

    claimed.set(normalized, { mount, file, fallback })
  }
  const routes = new Map<string, RouteTarget>()

  for (const mount of mounts) {
    for (const file of mount.routed) {
      claim(mount.prefix + file.path, mount, file)

      const slash = file.path.indexOf('/')
      const index = mount.index !== false && posix.basename(file.path) === mount.index

      let route: (RouteTarget & { kind: 'directory' }) | undefined
      if (slash === -1) {
        routes.set(mount.prefix + file.path, { kind: 'file', file, mount })
      } else {
        route = directoryRoute(routes, mount, file.path, file, slash)
      }

      if (index) {
        const directory = indexURL(mount, file)
        claim(directory, mount, file)

        // The index's directory as its top-level directory's wildcard captures it: `''` at the mount's root and
        // directly in a top-level directory, whose URL is then a route of its own.
        const capture = directory.slice(mount.prefix.length + slash + 1)
        if (capture === '') {
          routes.set(normalizeRoutePath(directory), { kind: 'file', file, mount, directory })
        } else {
          // Without its trailing slash, as the wildcard reaches it.
          const lookup = capture.slice(0, -1)
          route!.files.set(lookup, file)
          route!.indexes.set(lookup, directory)
        }
      }
    }

    for (const [path, file] of mount.aliases) {
      const url = mount.prefix + path
      claim(url, mount, file)

      const slash = path.indexOf('/')
      if (slash === -1) {
        routes.set(url, { kind: 'file', file, mount })
      } else {
        directoryRoute(routes, mount, path, file, slash)
      }
    }

    if (mount.fallback !== undefined) {
      const url = `${mount.prefix}*`
      const held = routes.get(url)

      if (held !== undefined) {
        throw new ErrStaticRouteConflict(
          url,
          describe(held.mount, firstOf(held)),
          describe(mount, mount.fallback),
          true,
        )
      }

      routes.set(url, { kind: 'fallback', file: mount.fallback, mount })

      // The router reads the prefix itself without its trailing slash, which the wildcard misses everywhere but at the
      // server's root: unless the mount's own index answers there, the fallback does, and claims it as a file would.
      const root = normalizeRoutePath(mount.prefix)
      if ((nested || mount.prefix !== '/') && routes.get(root)?.mount !== mount) {
        claim(root, mount, mount.fallback, true)
        routes.set(root, { kind: 'fallback', file: mount.fallback, mount })
      }
    }
  }

  return routes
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
    } as const
    routes.set(url, created)
    return created
  }

  if (route.kind === 'directory' && route.mount.anonymous === mount.anonymous) {
    route.files.set(lookup, file)
    return route
  }

  // One route has one config: mounts that disagree on `anonymous` cannot share a directory, and a fallback at the
  // directory's URL is another route.
  throw new ErrStaticRouteConflict(
    url,
    describe(route.mount, firstOf(route)),
    describe(mount, file),
    route.kind === 'fallback',
  )
}

/** The directory URL an index file answers at. */
function indexURL(mount: PreparedMount, file: PreparedFile): string {
  return mount.prefix + file.path.slice(0, file.path.length - posix.basename(file.path).length)
}

function firstOf(target: RouteTarget): PreparedFile {
  return target.kind === 'directory' ? target.first : target.file
}

/** A file as a start-up error names it: its path from the working directory. */
function describe(mount: PreparedMount, file: PreparedFile): string {
  return relative(process.cwd(), join(mount.root, file.path)).replaceAll('\\', '/')
}

/**
 * The handler of a file's route. An index given its directory's `location` sends a request without the trailing slash
 * there, so the page's relative URLs resolve against the directory.
 */
function fileHandler(file: PreparedFile, location: string | undefined): (ctx: IContext) => FileResponder | IContext {
  // A responder holds nothing of a request: one serves every request for the file.
  const responder = new FileResponder(file, 'route')

  return location === undefined
    ? () => responder
    : ctx => (unslashed(ctx) ? toDirectory(ctx, location, file) : responder)
}

/** Whether the request's path, as the client sent it, does not end in `/`. */
function unslashed(ctx: IContext): boolean {
  const path = ctx.req.path

  if (path !== '/' || ctx.req.basePath === '') {
    return !path.endsWith('/')
  }

  // The server reads the base path alone as "/", with or without its slash: only the URL as sent tells them apart.
  return !new URL(ctx.req.raw.url).pathname.endsWith('/')
}

/**
 * Sends the request to `location`, an index's directory URL as the server registers it, under the base the request
 * came with and with its query: no part of the request's path goes into the `Location`, so it never names another host.
 * The redirect is cached as `index`, the file it leads to, is.
 */
function toDirectory(ctx: IContext, location: string, index: PreparedFile): IContext {
  // The query as the server reads it: from a "?" that ends the path, up to a "#".
  const url = ctx.req.url
  const end = url.search(/[?#]/)
  const hash = url.indexOf('#', end)
  const search = end === -1 || url[end] !== '?' ? '' : url.slice(end, hash === -1 ? undefined : hash)

  return ctx.header('cache-control', index.cacheControl.route).redirect(ctx.req.basePath + location + search, 301)
}

/** Whether `name` is one of `files` with a fingerprint before its extension, as `fingerprinted` writes it. */
function stale(name: string | undefined, files: ReadonlySet<string>): boolean {
  const match = name === undefined ? null : FINGERPRINTED.exec(name)

  return match !== null && files.has(`${match[1]}${match[2] ?? ''}`)
}

/** A file's URL as `ctx.req.path` reads a request for it: a `%` stays `%25`. */
function asRequested(url: string): string {
  return url.replaceAll('%', '%25')
}

function directoryHandler(
  files: ReadonlyMap<string, PreparedFile>,
  indexes: ReadonlyMap<string, string>,
): (ctx: IContext) => FileResponder | IContext {
  // One responder per file, built on its first request: it holds nothing of a request.
  const responders = new Map<PreparedFile, FileResponder>()

  return ctx => {
    // The router matches a reserved escape (`%2F`, `%2B`, …) as written and decodes it in the wildcard, which could
    // then name a file by a URL another route answers. A file is served only when the request path ends in its URL as
    // written; what the router matched before that is the scope's.
    const lookup = ctx.req.param('*')
    const file = lookup === undefined ? undefined : files.get(lookup)

    if (file === undefined || !normalizeRoutePath(ctx.req.path).endsWith(`/${asRequested(lookup!)}`)) {
      throw new ErrHTTPNotFound(`Route ${ctx.req.method}:${ctx.req.url} not found`)
    }

    const location = indexes.get(lookup!)
    if (location !== undefined && unslashed(ctx)) {
      return toDirectory(ctx, location, file)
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
      throw new ErrHTTPNotFound(`Route ${ctx.req.method}:${ctx.req.url} not found`)
    }

    return responder
  }
}
