import type { Stats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'

import { ErrHTTPForbidden, type IContext } from '@caffeinejs/http'

import { escaped, notFound, toDirectory, unslashed } from './_directory.js'
import { contentTypeOf } from './content_type.js'
import { readListing, sendListing } from './listing.js'
import { nameProblem, pathServed } from './manifest/manifest.js'
import { isoSecond } from './scan/scan.js'
import { FileResponder, namesNothing, representationOf } from './serve.js'
import type { PreparedMount } from './static.js'

/**
 * The mount-relative path a live route's request names, or `undefined` when it names nothing: a reserved escape the
 * router decoded, or an empty, `.` or `..` segment, or one holding `\` or failing `nameProblem`. `''` is the root.
 */
export function requestPath(ctx: IContext): string | undefined {
  const lookup = ctx.req.param('*') ?? ''

  if (lookup === '') {
    return ''
  }

  if (escaped(ctx, lookup)) {
    return undefined
  }

  // The matcher strips one trailing slash: `/docs//` reaches here as `docs/`, whose empty segment names nothing.
  const named = lookup
    .split('/')
    .every(
      segment =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        !segment.includes('\\') &&
        nameProblem(segment) === undefined,
    )

  return named ? lookup : undefined
}

/**
 * The handler of a live mount's routes. `location` turns a directory's URL under the server's path, ending in `/`,
 * into the redirect target, as the mount's index redirects use it.
 *
 * Every check reads the one path {@link requestPath} returns: the mount's rules, then the disk, where the path must
 * resolve to itself, so a symlink on the way or a case alias names nothing. A directory answers with its index, which
 * passes the same checks, or else with its listing, which holds only what those checks serve.
 */
export function liveHandler(
  mount: PreparedMount,
  location: (directory: string) => string,
): (ctx: IContext) => Promise<FileResponder | IContext> {
  return async ctx => {
    const path = requestPath(ctx)

    if (path === undefined) {
      throw notFound(ctx)
    }

    const rule = pathServed(path, mount)

    if (rule === 'deny') {
      throw new ErrHTTPForbidden()
    }

    const found = rule === 'serve' ? await onDisk(mount, path) : undefined

    if (found === undefined) {
      throw notFound(ctx)
    }

    if (found.stats.isFile()) {
      // A file asked for as a directory is a 404 when `trailingSlash.file` says so; the root names no file.
      if (path === '' || (!unslashed(ctx) && mount.trailingSlash.file === 'not-found')) {
        throw notFound(ctx)
      }

      return fileResponder(mount, path, found.real, found.stats)
    }

    return directoryAnswer(ctx, mount, path, found.real, location(directoryURL(path, mount)))
  }
}

/**
 * The answer to a request for the directory at `path`, real path `real`: its index, or else its listing, and without
 * the trailing slash a redirect to `location` unless `trailingSlash.directory` is `'serve'`.
 */
async function directoryAnswer(
  ctx: IContext,
  mount: PreparedMount,
  path: string,
  real: string,
  location: string,
): Promise<FileResponder | IContext> {
  const index = await indexOf(mount, path)

  if (index !== undefined) {
    return unslashed(ctx) && mount.trailingSlash.directory !== 'serve'
      ? toDirectory(ctx, location, mount.policy.routeCacheControl(index.path))
      : fileResponder(mount, index.path, index.real, index.stats)
  }

  if (mount.listing === undefined) {
    throw notFound(ctx)
  }

  if (unslashed(ctx) && mount.trailingSlash.directory !== 'serve') {
    return toDirectory(ctx, location, mount.listingCacheControl)
  }

  let listing
  try {
    listing = await readListing(real, directoryPath(path), mount)
  } catch {
    throw notFound(ctx)
  }

  return sendListing(ctx, listing, mount.listing, mount.listingCacheControl)
}

/** A path under the mount as it stands on disk: a regular file or a directory, reached through no symlink. */
interface OnDisk {
  readonly real: string
  readonly stats: Stats
}

/**
 * What `path` names on disk, when it resolves to exactly itself under the mount's real root and is a regular file or
 * a directory. A path missing on disk names nothing; any other failure is a `403`, the path being one it cannot
 * verify.
 */
async function onDisk(mount: PreparedMount, path: string): Promise<OnDisk | undefined> {
  const absolute = path === '' ? mount.real : join(mount.real, path)

  // `join` resolves a `..` an index can hold: what lands outside the root names nothing, wherever it resolves.
  const under = relative(mount.real, absolute)
  if (under.startsWith('..') || isAbsolute(under)) {
    return undefined
  }

  try {
    // The native call: it spells the path as the disk does, so a case alias differs from `absolute` too.
    if ((await realpath(absolute)) !== absolute) {
      return undefined
    }

    const stats = await lstat(absolute)

    return stats.isFile() || stats.isDirectory() ? { real: absolute, stats } : undefined
  } catch (err) {
    // `realpath` follows a symlink before it can be refused: one whose target cannot be searched still names nothing.
    if (namesNothing(err) || (await throughSymlink(mount.real, path))) {
      return undefined
    }

    throw new ErrHTTPForbidden(undefined, { cause: err })
  }
}

/** Whether a segment of `path` under `root` is a symlink, of the segments the disk lets it read. */
async function throughSymlink(root: string, path: string): Promise<boolean> {
  const segments = path.split('/')
  const stats = await Promise.all(
    segments.map((_, i) => lstat(join(root, ...segments.slice(0, i + 1))).catch(() => undefined)),
  )

  return stats.some(stat => stat?.isSymbolicLink() === true)
}

/** The index of the directory at `path`, when the mount has one and serves it. */
async function indexOf(mount: PreparedMount, path: string): Promise<(OnDisk & { readonly path: string }) | undefined> {
  if (mount.index === false) {
    return undefined
  }

  const index = path === '' ? mount.index : `${path}/${mount.index}`

  if (pathServed(index, mount) !== 'serve') {
    return undefined
  }

  const found = await onDisk(mount, index)

  return found?.stats.isFile() === true ? { ...found, path: index } : undefined
}

/** The path of the directory at `path` under the mount as a listing names it: `''`, or ending in `/`. */
function directoryPath(path: string): string {
  return path === '' ? '' : `${path}/`
}

/** The URL of the directory at `path` under the server's path, ending in `/`. */
function directoryURL(path: string, mount: PreparedMount): string {
  return mount.prefix + directoryPath(path)
}

/** Serves the file at `real` with the headers the mount gives `path`, its weak `ETag` from its size and change time. */
function fileResponder(mount: PreparedMount, path: string, real: string, stats: Stats): FileResponder {
  const type = contentTypeOf(path)?.type ?? 'application/octet-stream'
  const lastModified = isoSecond(stats.mtimeMs)
  const validators = {
    etag: `W/"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`,
    lastModified: new Date(lastModified),
  }
  const extra = mount.policy.headers(path, { type, size: stats.size, lastModified })

  return new FileResponder(
    {
      path,
      hash: '',
      live: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs },
      identity: representationOf('identity', real, stats.size, validators, type, extra),
      variants: [],
      encodings: [],
      cacheControl: { route: mount.policy.routeCacheControl(path), sendFile: mount.policy.sendFileCacheControl(path) },
    },
    'route',
  )
}
