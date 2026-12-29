import { ErrHTTPNotFound, normalizeRoutePath, type IContext } from '@caffeinejs/http'

import { writeCacheControl } from './serve.js'

/** A file's URL as `ctx.req.path` reads a request for it: a `%` stays `%25`. */
export function asRequested(url: string): string {
  return url.replaceAll('%', '%25')
}

/** Whether the request's path, as the client sent it, does not end in `/`. */
export function unslashed(ctx: IContext): boolean {
  const path = ctx.req.path

  if (path !== '/' || ctx.req.basePath === '') {
    return !path.endsWith('/')
  }

  // The server reads the base path alone as "/", with or without its slash: only the URL as sent tells them apart.
  return !new URL(ctx.req.raw.url).pathname.endsWith('/')
}

/** Redirects to `location`, a directory URL under the server's path, with the request's base path and query. */
export function toDirectory(ctx: IContext, location: string, cacheControl: string): IContext {
  // The query as the server reads it: from a "?" that ends the path, up to a "#".
  const url = ctx.req.url
  const end = url.search(/[?#]/)
  const hash = url.indexOf('#', end)
  let search = ''
  if (end !== -1 && url[end] === '?') {
    search = url.slice(end, hash === -1 ? undefined : hash)
  }

  // No part of the request's path goes into the `Location`, so it never names another host.
  return writeCacheControl(ctx, cacheControl).redirect(ctx.req.basePath + location + search, 301)
}

/** Whether the router decoded a reserved escape (`%2F`, `%2B`, …) into `lookup`, the wildcard's value. */
export function escaped(ctx: IContext, lookup: string): boolean {
  // Decoded, `lookup` could name a file by a URL another route answers.
  return !normalizeRoutePath(ctx.req.path).endsWith(`/${asRequested(lookup)}`)
}

/** The `404` a route of the plugin answers a URL it serves nothing at with. */
export function notFound(ctx: IContext): ErrHTTPNotFound {
  return new ErrHTTPNotFound(`Route ${ctx.req.method}:${ctx.req.url} not found`)
}
