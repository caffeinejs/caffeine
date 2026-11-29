import { RouteOptions } from '@caffeinejs/http'

import type { CacheControlOptions } from '../cache_control.js'

/**
 * Caches responses for a controller or a single route, or turns caching off with `false`.
 *
 * It is the decorator form of `.config({ cache: { ... } })`.
 */
export function CacheControl(options: CacheControlOptions | false = {}) {
  return RouteOptions({ cache: options })
}
