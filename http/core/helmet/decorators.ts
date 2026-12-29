import { RouteOptions } from '../routing/options.js'
import type { HelmetConfig } from './helmet.js'

/**
 * Sets the `helmet` option of a route, or of every route of a controller: `false` writes no header on its answers. It
 * needs `helmet()` over the route.
 */
export function Helmet(options: HelmetConfig | boolean) {
  return RouteOptions({ helmet: options })
}
