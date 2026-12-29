import type { ErrorHandlerRef } from '../core/error/index.js'
import { configureRoute, configureRouteGroup } from './registrar/registrar.js'

/**
 * Attaches error handlers to a controller or a route, each by its class or by the name `@Named` gave it. A route's are
 * asked before its controller's, and those before the global ones.
 */
export function CatchWith(...handlers: ErrorHandlerRef[]) {
  return (fn: Function, context: ClassDecoratorContext | ClassMemberDecoratorContext): void => {
    if (context.kind === 'class') {
      configureRouteGroup(context, fn, spec => spec.catchBy(handlers))
    } else {
      configureRoute(context, spec => spec.catchBy(handlers))
    }
  }
}
