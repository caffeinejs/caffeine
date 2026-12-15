import type { IContext, RouteDefinition } from '@caffeinejs/http'

import { cacheRouteResolver } from './_observe.js'
import { tagsResolver } from './_util.js'
import type { CacheDeps, CacheTags } from './cache_control.js'
import { withStoreSignal } from './store_signal.js'

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /**
     * Read by the caching plugin: the tags this route evicts after a successful mutating request. Set it on the route
     * that mutates: under a router's `.config(...)` it covers every route of the router, and a read evicts too.
     */
    cacheInvalidate?: CacheInvalidateOptions | false
  }
}

export interface CacheInvalidateOptions {
  /**
   * The tags to evict once the request is answered with a `2xx` or a `3xx`: every entry stored under any of
   * them, whatever route stored it. Non-empty strings; a list that is empty or holds anything else is refused at
   * start-up.
   *
   * A function names them from the request, such as `` req => [`product:${req.param('id')}`] ``, and must spell a tag as
   * the route that caches does. It runs once the request is validated and before the handler, so it reads the values
   * validation converted, the body included. When it throws, or returns anything but a list of non-empty strings, the
   * request fails and the handler does not run. An empty list evicts nothing.
   */
  tags: CacheTags
}

/**
 * Attaches the eviction hook to one route, per its `@CacheInvalidate` options.
 *
 * Evicts by tag after a mutating request answered with a `2xx` or a `3xx`, on the store the cache hooks write
 * to. A store that rejects the eviction does not fail the response.
 *
 * @throws ErrConfiguration When `tags` is missing, or a list that is empty or holds a tag that is not a non-empty
 *   string.
 */
export function attachCacheInvalidateHook(route: RouteDefinition, opts: CacheInvalidateOptions, deps: CacheDeps): void {
  // Required tags always resolve to a reader.
  const tagsOf = tagsResolver(route, opts.tags, { what: 'cache invalidation', required: true })!

  const { store, observer, storeTimeout } = deps
  const routeOf = cacheRouteResolver(route)

  // RFC 9111 §4.4 — a non-error response, 2xx or 3xx, invalidates: a 303 after a form post evicts like a 200.
  // The event fires once the store settled: an eviction that rejected did not happen, and it costs the cache,
  // never the response to a mutation that already went through. The mutation is done, so the eviction is not
  // tied to the request's own signal. A response that evicts nothing is finished here and now.
  async function evict(ctx: IContext, tags: readonly string[]): Promise<void> {
    try {
      await withStoreSignal('evict', undefined, storeTimeout, signal => store.evictByTag(tags, { signal }))
      observer?.onInvalidate?.({ route: routeOf(ctx), tags })
    } catch (error) {
      observer?.onError?.({ route: routeOf(ctx), operation: 'evict', error })
    }
  }

  const evicts = (ctx: IContext): boolean => ctx.statusCode >= 200 && ctx.statusCode < 400

  if (typeof opts.tags !== 'function') {
    route.onSend(ctx => (evicts(ctx) ? evict(ctx, tagsOf(ctx.req)) : undefined))
    return
  }

  // Named before the handler runs: a function that throws then fails a request that has changed nothing yet.
  const named = new WeakMap<IContext, readonly string[]>()
  route.onBeforeHandler(ctx => {
    named.set(ctx, tagsOf(ctx.req))
  })
  route.onSend(ctx => {
    const tags = named.get(ctx)
    return tags !== undefined && tags.length > 0 && evicts(ctx) ? evict(ctx, tags) : undefined
  })
}
