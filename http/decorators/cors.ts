import type { CORSConfig } from '../core/cors/cors.js'
import { RouteOptions } from '../core/routing/options.js'

/**
 * Sets a route's CORS settings, or every route's of a controller, over those of `cors()`; `false` turns CORS off for
 * its answers. A preflight reads the settings of the `OPTIONS` route it lands on.
 */
export function CORS(options: CORSConfig | boolean) {
  return RouteOptions({ cors: options })
}
