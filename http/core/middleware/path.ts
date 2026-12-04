import { joinRoutePath, literalPrefix, normalizeRoutePath, underPrefix } from '../routing/paths.js'
import type { MiddlewarePath } from './middleware.js'
import type { ResolvedMiddleware } from './use_list.js'

// Path matching for middleware registered under a path, against `ctx.req.path`.

/**
 * What a middleware's path matches: each of its literal prefixes, on whole segments and case-sensitively, as the router
 * matches a route.
 */
export function prefixMatcher(path: MiddlewarePath): (path: string) => boolean {
  const prefixes = pathsOf(path).map(literalPrefix)
  return request => prefixes.some(prefix => underPrefix(request, prefix))
}

/**
 * A router's or a controller's middleware with each path joined to `base`, that scope's path: `/jobs` added by a
 * router at `/admin` covers `/admin/jobs`. A middleware with no path covers every route of the scope already.
 */
export function placeMiddlewares(base: string, middlewares: readonly ResolvedMiddleware[]): ResolvedMiddleware[] {
  if (middlewares.every(middleware => middleware.path === undefined)) {
    return [...middlewares]
  }

  // `::` reads as `:`, as the request path holds it.
  const text = base.replaceAll('::', ':')
  return middlewares.map(middleware =>
    middleware.path === undefined
      ? middleware
      : { ...middleware, path: pathsOf(middleware.path).map(path => joinRoutePath(text, normalizeRoutePath(path))) },
  )
}

function pathsOf(path: MiddlewarePath): readonly string[] {
  return typeof path === 'string' ? [path] : path
}
