import type { BodyMode } from '../core/routing/spec.js'
import { configureRoute } from './registrar/registrar.js'

/**
 * Hands the handler the raw request body, unparsed whatever its content type: `'buffer'` reads it whole, `'stream'`
 * leaves it unread. The route's `bodyLimit`, or the server's, holds for both.
 */
export function Body(mode: BodyMode) {
  return (_fn: Function, context: ClassMemberDecoratorContext): void => {
    configureRoute(context, route => route.bodyAs(mode))
  }
}
