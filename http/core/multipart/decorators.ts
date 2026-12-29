import { RouteOptions } from '../routing/options.js'
import type { MultipartConfig } from './multipart.js'

/**
 * Sets the `multipart` option of a route, or of every route of a controller. It needs `multipart()` over the route, and
 * the route's `bodyLimit` still caps the whole body.
 */
export function Multipart(config: MultipartConfig) {
  return RouteOptions({ multipart: config })
}
