import { RouteOptions } from '../routing/options.js'
import type { HelmetConfig } from './helmet.js'

/**
 * Sets a route's security headers, or every route's of a controller, over `helmet()`'s, member by member: `false`
 * writes none on its answers, `true` keeps the plugin's. A `contentSecurityPolicy` object overlays the plugin's,
 * directive by directive, unless it sets `useDefaults: false`. Under `global(false)`, it is what opts the route in.
 *
 * On a controller it sets every method, one added later included; on a method it decides for that method whatever the
 * controller declared. It needs `helmet()` over the route. It is the decorator form of `.config({ helmet: ... })`.
 */
export function Helmet(options: HelmetConfig | boolean) {
  return RouteOptions({ helmet: options })
}
