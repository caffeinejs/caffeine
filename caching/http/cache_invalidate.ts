import type { IContext, RouteDefinition } from '@caffeinejs/http'

import { cacheRouteResolver } from './_observe.js'
import { tagsResolver } from './_util.js'
import type { CacheDeps, CacheTags } from './cache_control.js'
import { withStoreSignal } from './store_signal.js'

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /**
     * Read by the caching plugin: the tags this route evicts after a mutating request answered with a `2xx` or a
     * `3xx`, and after a failed one as {@link CacheInvalidateOptions.evictOnError} says. Set it on the route that
     * mutates: under a router's `.config(...)` it covers every route of the router, and a read evicts too.
     */
    cacheInvalidate?: CacheInvalidateOptions | false
  }
}

export interface CacheInvalidateOptions {
  /**
   * The tags to evict once the request is answered with a `2xx` or a `3xx`, or failed as `evictOnError` says: every
   * entry stored under any of them, whatever route stored it. Non-empty strings; a list that is empty or holds
   * anything else is refused at start-up.
   *
   * A function names them from the request, such as `` req => [`product:${req.param('id')}`] ``, and must spell a tag as
   * the route that caches does. It runs once the request is validated and before the handler, so it reads the values
   * validation converted, the body included. When it throws, or returns anything but a list of non-empty strings, the
   * request fails and the handler does not run. An empty list evicts nothing.
   */
  tags: CacheTags
  /**
   * Evicts on a `4xx` or a `5xx` too, for a handler that can save its change and then fail. Defaults to `false`.
   *
   * A request that a guard or validation refuses evicts nothing. When the request times out, the eviction runs as the
   * `503` goes out: a change saved after that is not covered.
   */
  evictOnError?: boolean
}

/**
 * Attaches the eviction hook to one route, per its `@CacheInvalidate` options.
 *
 * Evicts by tag after a mutating request answered with a `2xx` or a `3xx`, and after a failed one as
 * {@link CacheInvalidateOptions.evictOnError} says, on the store the cache hooks write to. A store that rejects the
 * eviction does not fail the response.
 *
 * @throws ErrConfiguration When `tags` is missing, or a list that is empty or holds a tag that is not a non-empty
 *   string.
 */
export function attachCacheInvalidateHook(route: RouteDefinition, opts: CacheInvalidateOptions, deps: CacheDeps): void {
  // Required tags always resolve to a reader.
  const tagsOf = tagsResolver(route, opts.tags, { what: 'cache invalidation', required: true })!

  const { store, observer, storeTimeout } = deps
  const routeOf = cacheRouteResolver(route)

  // RFC 9111 §4.4 — a non-error response, 2xx or 3xx, invalidates: a 303 after a form post evicts like a 200; under
  // `evictOnError`, so does an error once the tags are named. The event fires once the store settled: an eviction that
  // rejected did not happen, and it costs the cache, never the response to a mutation that already went through. The
  // handler is over or given up on, so the eviction is not tied to the request's own signal. A response that evicts
  // nothing is finished here and now.
  async function evict(ctx: IContext, tags: readonly string[]): Promise<void> {
    try {
      await withStoreSignal('evict', undefined, storeTimeout, signal => store.evictByTag(tags, { signal }))
      observer?.onInvalidate?.({ route: routeOf(ctx), tags })
    } catch (error) {
      observer?.onError?.({ route: routeOf(ctx), operation: 'evict', error, tags })
    }
  }

  const evictOnError = opts.evictOnError === true
  const evicts = (ctx: IContext): boolean => evictOnError || (ctx.statusCode >= 200 && ctx.statusCode < 400)

  if (typeof opts.tags !== 'function' && !evictOnError) {
    route.onSend(function cacheInvalidate(ctx) {
      return evicts(ctx) ? evict(ctx, tagsOf(ctx.req)) : undefined
    })
    return
  }

  // Named before the handler runs: a function that throws then fails a request that has changed nothing yet, and a
  // request a guard or validation refused has no tags, so it evicts nothing whatever its status. Kept by `ctx.vars`: what
  // answers a timeout is handed another object as its context.
  const named = new WeakMap<IContext['vars'], readonly string[]>()
  route.onBeforeHandler(function cacheInvalidate(ctx) {
    named.set(ctx.vars, tagsOf(ctx.req))
  })
  route.onSend(function cacheInvalidate(ctx) {
    const tags = named.get(ctx.vars)
    return tags !== undefined && tags.length > 0 && evicts(ctx) ? evict(ctx, tags) : undefined
  })
}
