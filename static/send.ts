import { ErrHTTPNotFound, type Responder, type ServedRoute } from '@caffeinejs/http'

import { resolveRoot } from './builder.js'
import type { StaticRoot } from './config.js'
import { ErrStaticFileUnavailable } from './errors.js'
import { FileResponder, type PreparedFile } from './serve.js'
import { kServedMounts, type ServedMount } from './static.js'

/**
 * The slice of an `IContext` {@link sendFile} reads: the route, whose server's mounts it sends from. A structural
 * slice, so every context fits.
 */
export interface StaticContext {
  readonly route: ServedRoute | undefined
}

/**
 * Sends a file a `staticFiles(...)` mount lists, from a handler: the handler returns what this returns.
 *
 * The answer is the one the mount's own route gives, `Accept-Encoding`, preconditions and a range included, with
 * `Cache-Control` always `private`: this cannot see the gate of the route that called it. A file `unrouted` keeps off
 * the router is sent all the same. Preconditions and ranges apply to a `GET` or a `HEAD` the handler left at `200`; a
 * status it set is kept, with the whole file.
 *
 * `path` is the manifest's key as written, such as `'100%.txt'`, or, with a leading `/`, a URL path: the slash is
 * dropped and each segment percent-decoded, so `'/100%25.txt'` names the same file. A decoded segment holding a `/`
 * names nothing. A path the manifest does not list, `..` included, is a `404`. `root` picks the mount by the root its
 * `.serve(...)` was given; without it, the first mount that is not in live mode, and when every mount is, the call
 * throws. On a request no route matched, such as one an error handler answers, there is no route to find the mounts
 * by.
 *
 * @throws {@link ErrStaticFileUnavailable} when no `staticFiles(...)` is installed, no mount serves `root`, `root`
 *   names a live mount, or on a request no route matched
 * @throws `ErrHTTPNotFound` when the mount lists no such file
 * @example
 * ```ts
 * .get('/*', ctx => (isDocumentRequest(ctx) ? sendFile(ctx, 'index.html', DIST) : notFound(ctx)))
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
 * The mount a static helper reads: the one serving `root`, or the first.
 *
 * @throws {@link ErrStaticFileUnavailable} on a request no route matched, with no `staticFiles(...)` installed or
 *   serving no root, with a root no mount serves, or a live mount: named by `root`, or the only ones there are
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
