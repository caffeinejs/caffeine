import { RouteAuthzOptions } from '../core/routing/spec.js'
import { defineClassOrMemberDecorator } from './_decorator_util.js'
import { configureRoute, configureRouteGroup } from './registrar/registrar.js'

/**
 * Protects a route, or every route of a controller: with no policy or role named, by the application's default policy.
 * Declarations add up, except that a method's `schemes` replace its controller's.
 */
export function Authorize(opts: Omit<RouteAuthzOptions, 'allowAnonymous'> = {}) {
  return defineClassOrMemberDecorator(
    (target, context) => configureRouteGroup(context, target, spec => spec.authorize(opts)),
    context => configureRoute(context, spec => spec.authorize(opts)),
  )
}
