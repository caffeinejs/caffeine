import type { StaticRoot } from './config.js'
import { ErrStaticFileUnavailable } from './errors.js'
import { listedFile, servedMount, type StaticContext } from './send.js'

/** The slice of an `IContext` {@link assetURL} reads: the route and the base path the request came under. */
export interface AssetContext extends StaticContext {
  readonly req: { readonly basePath: string }
}

/**
 * The fingerprinted URL of a file a mount routes, for HTML a handler renders. `path` and `root` are read as `sendFile`
 * reads them.
 *
 * @throws {@link ErrStaticFileUnavailable} when no mount is found, the mount lists no such file, or `unrouted` keeps it
 *   off the router
 * @example
 * ```ts
 * `<script type="module" src="${assetURL(ctx, 'assets/app.js')}"></script>`
 * ```
 */
export function assetURL(ctx: AssetContext, path: string, root?: StaticRoot): string {
  const mount = servedMount(ctx, root, 'assetURL', path)
  const file = listedFile(mount, path)

  if (file === undefined) {
    throw new ErrStaticFileUnavailable('assetURL', 'unlisted', path, mount.root)
  }

  const url = mount.urls.get(file.path)

  if (url === undefined) {
    throw new ErrStaticFileUnavailable('assetURL', 'unrouted', path, mount.root)
  }

  return ctx.req.basePath + mount.path + url
}

/**
 * The subresource integrity value of a file a mount lists, `sha256-<base64>`. `path` and `root` are read as `sendFile`
 * reads them.
 *
 * @throws {@link ErrStaticFileUnavailable} when no mount is found, or the mount lists no such file
 */
export function assetIntegrity(ctx: StaticContext, path: string, root?: StaticRoot): string {
  const mount = servedMount(ctx, root, 'assetIntegrity', path)
  const file = listedFile(mount, path)

  if (file === undefined) {
    throw new ErrStaticFileUnavailable('assetIntegrity', 'unlisted', path, mount.root)
  }

  return `sha256-${file.hash}`
}
