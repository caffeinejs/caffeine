import type { BodyMode } from '../core/routing/spec.js'
import { configureRoute } from './registrar/registrar.js'

/**
 * Hands the handler the raw request body, unparsed whatever its content type, held to the route's `bodyLimit` or the
 * server's. It is `undefined` for a request that carries neither a body nor a Content-Type.
 *
 * `'buffer'` reads it whole: a longer body is refused with a 413 before the handler runs. The bytes are a `Buffer`
 * for a request a socket brought to `node()`, and a `Uint8Array` otherwise, from `request()` too.
 *
 * `'stream'` leaves it unread: a body declaring a longer Content-Length is refused with a 413 before the handler runs,
 * and one declaring none fails the stream with a 413 as it passes the limit.
 */
export function Body(mode: BodyMode) {
  return (_fn: Function, context: ClassMemberDecoratorContext): void => {
    configureRoute(context, route => route.bodyAs(mode))
  }
}
