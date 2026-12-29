import { defineClassOrMemberDecorator } from './_decorator_util.js'
import { configureRoute, configureRouteGroup } from './registrar/registrar.js'

/**
 * Opens a route to anyone, whatever its controller requires. On a controller, it opens the methods that carry no
 * `@Authorize` or `@Roles` of their own.
 */
export function AllowAnonymous() {
  return defineClassOrMemberDecorator(
    (target, context) => configureRouteGroup(context, target, spec => spec.authorize({ allowAnonymous: true })),
    context => configureRoute(context, spec => spec.authorize({ allowAnonymous: true })),
  )
}
