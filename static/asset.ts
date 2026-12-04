import type { StaticRoot } from './config.js'
import { ErrStaticFileUnavailable } from './errors.js'
import { listedFile, servedMount, type StaticContext } from './send.js'

/**
 * The slice of an `IContext` {@link assetURL} reads: the route, the base path the request came under and the values of
 * its path's parameters.
 */
export interface AssetContext extends StaticContext {
  readonly req: { readonly basePath: string; param(name: string): string | undefined }
}

/**
 * The fingerprinted URL of a file a mount routes, for HTML a handler renders: the server's path under the base path
 * the request came with, a parameter in it filled with the request's value, then the file's path with the first 10
 * characters of its hash before the extension. That URL answers the file's bytes only, cached as `immutable`.
 *
 * `path` and `root` read as `sendFile`'s do.
 *
 * @throws {@link ErrStaticFileUnavailable} when no mount is found as `sendFile` finds one, a live mount among them,
 *   the mount lists no such file, or `unrouted` keeps it off the router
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

  const under = mount.path
    .map(part =>
      part.kind === 'text'
        ? encodeURI(part.text)
        : part.kind === 'param'
          ? encodeURIComponent(ctx.req.param(part.name) ?? '')
          : '',
    )
    .join('')

  return ctx.req.basePath + under + url
}

/**
 * The subresource integrity value of a file a mount lists, `sha256-<base64>`, for `<script integrity>` and
 * `<link integrity>`. A file `unrouted` keeps off the router has one too.
 *
 * `path` and `root` read as `sendFile`'s do.
 *
 * @throws {@link ErrStaticFileUnavailable} when no mount is found as `sendFile` finds one, a live mount among them,
 *   or the mount lists no such file
 */
export function assetIntegrity(ctx: StaticContext, path: string, root?: StaticRoot): string {
  const mount = servedMount(ctx, root, 'assetIntegrity', path)
  const file = listedFile(mount, path)

  if (file === undefined) {
    throw new ErrStaticFileUnavailable('assetIntegrity', 'unlisted', path, mount.root)
  }

  return `sha256-${file.hash}`
}
