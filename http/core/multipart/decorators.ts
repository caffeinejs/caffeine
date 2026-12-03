import { RouteOptions } from '../routing/options.js'
import type { MultipartConfig } from './multipart.js'

/**
 * Sets a route's multipart settings, or every route's of a controller, over `multipart()`'s, member by member.
 *
 * On a controller it sets every method; a method's own replaces the controller's whole. It needs `multipart()` over
 * the route, and outside every `multipart()` it does nothing. Start-up fails where it reaches a method that carries a
 * body and that the `multipart()` over it does not cover, one reading its body with `@Body('stream')` among them. The
 * route's `bodyLimit` still caps the whole body. It is the decorator form of `.config({ multipart: ... })`.
 */
export function Multipart(config: MultipartConfig) {
  return RouteOptions({ multipart: config })
}
