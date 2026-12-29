import { ErrHTTPNotFound, type Responder, type Route } from '@caffeinejs/http'

import { resolveRoot } from './builder.js'
import type { StaticRoot } from './config.js'
import { ErrStaticFileUnavailable } from './errors.js'
import { FileResponder, type PreparedFile } from './serve.js'
import { kServedMounts, type ServedMount } from './static.js'

/** The part of an `IContext` {@link sendFile} reads. */
export interface StaticContext {
  readonly route: Route | undefined
}

/**
 * Answers with a file a `staticFiles(...)` mount lists, `unrouted` ones included: return it from the handler. `path` is
 * the file's manifest key, and `root` picks the mount by its directory, the first that is not live by default.
 *
 * @throws {@link ErrStaticFileUnavailable} when no mount is found, or `root` names a live one
 * @throws `ErrHTTPNotFound` when the mount lists no such file
 * @example
 * ```ts
 * .get('/dashboard', ctx => sendFile(ctx, 'index.html'))
 * ```
 */
export function sendFile(ctx: StaticContext, path: string, root?: StaticRoot): Responder {
  const file = listedFile(servedMount(ctx, root, 'sendFile', path), path)

  if (file === undefined) {
    throw new ErrHTTPNotFound()
  }

  return new FileResponder(file, 'sendFile')
}

/**
 * The mount a static helper reads: the one serving `root`, or the first that is not live.
 *
 * @throws {@link ErrStaticFileUnavailable} when no such mount is found, or `root` names a live one
 */
export function servedMount(
  ctx: StaticContext,
  root: StaticRoot | undefined,
  helper: 'sendFile' | 'assetURL' | 'assetIntegrity',
  path: string,
): ServedMount {
  const route = ctx.route

  if (route === undefined) {
    throw new ErrStaticFileUnavailable(helper, 'unmatched', path)
  }

  const served = route.options[kServedMounts]

  if (served === undefined) {
    throw new ErrStaticFileUnavailable(helper, 'uninstalled', path)
  }

  // Without a root, the first mount the helpers can read: a live mount serves its files from its routes only.
  const mount =
    root === undefined
      ? served.mounts.find(({ live }) => !live)
      : served.mounts.find(({ root: served }) => served === resolveRoot(root))

  if (mount === undefined && root !== undefined) {
    throw new ErrStaticFileUnavailable(helper, 'root', path, resolveRoot(root))
  }

  if (mount === undefined) {
    throw served.mounts.length > 0
      ? new ErrStaticFileUnavailable(helper, 'live', path, served.mounts[0]!.root)
      : new ErrStaticFileUnavailable(helper, 'empty', path)
  }

  if (mount.live) {
    throw new ErrStaticFileUnavailable(helper, 'live', path, mount.root)
  }

  return mount
}

/** The file `path` names in `mount`, read as `sendFile` reads it, or `undefined`. */
export function listedFile(mount: ServedMount, path: string): PreparedFile | undefined {
  const key = manifestKey(path)
  return key === undefined ? undefined : mount.files.get(key)
}

/** The manifest key `path` names: itself, or for a URL path, the path without its leading `/`, each segment decoded. */
function manifestKey(path: string): string | undefined {
  if (!path.startsWith('/')) {
    return path
  }

  try {
    const segments = path
      .slice(1)
      .split('/')
      .map(segment => decodeURIComponent(segment))

    return segments.some(segment => segment.includes('/')) ? undefined : segments.join('/')
  } catch {
    return undefined
  }
}
