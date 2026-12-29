import { defineClassOrMemberDecorator } from './_decorator_util.js'
import { configureRoute, configureRouteGroup } from './registrar/registrar.js'

/**
 * Requires the caller to hold any one of `roles`. Declarations add up: `@Roles('admin')` beside `@Roles('manager')`, or
 * on the controller and the method, requires both.
 */
export function Roles(...roles: string[]) {
  return defineClassOrMemberDecorator(
    (target, context) => configureRouteGroup(context, target, spec => spec.authorize({ roles })),
    context => configureRoute(context, spec => spec.authorize({ roles })),
  )
}
