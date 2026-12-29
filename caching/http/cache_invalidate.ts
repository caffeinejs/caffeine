import type { IContext, RouteDefinition } from '@caffeinejs/http'

import { cacheRouteResolver } from './_observe.js'
import { tagsResolver } from './_util.js'
import type { CacheDeps, CacheTags } from './cache_control.js'
import { withStoreSignal } from './store_signal.js'

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /**
     * The tags this route evicts after a request. Set it on the route that mutates: under a router's `.config(...)`,
     * its reads evict too.
     */
    cacheInvalidate?: CacheInvalidateOptions | false
  }
}

export interface CacheInvalidateOptions {
  /**
   * The tags to evict, spelled as the caching route spells them: at least one non-empty string, or a function that
   * reads them off the validated request.
   */
  tags: CacheTags
  /** Evicts on a `4xx` or a `5xx` too, for a handler that can save its change and then fail. Defaults to `false`. */
  evictOnError?: boolean
}

/**
 * Makes one route evict its tags after a request, as `opts` says. `cachePlugin` does it for each route that declares
 * `cacheInvalidate`.
 *
 * @throws ErrConfiguration when `tags` is missing or empty, or lists something other than a non-empty string.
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
  // request a guard or validation refused has no tags, so it evicts nothing whatever its status.
  const named = new WeakMap<IContext, readonly string[]>()
  route.onBeforeHandler(function cacheInvalidate(ctx) {
    named.set(ctx, tagsOf(ctx.req))
  })
  route.onSend(function cacheInvalidate(ctx) {
    const tags = named.get(ctx)
    return tags !== undefined && tags.length > 0 && evicts(ctx) ? evict(ctx, tags) : undefined
  })
}
