import type { InjectionToken } from '@caffeinejs/di'

import type { MiddlewareResolvable, MiddlewareTarget, UsedMiddlewareFn } from '../core/middleware/middleware.js'
import type { HTTPPlugin } from '../plugin.js'
import { configureRouteGroup } from './registrar/registrar.js'

/**
 * Uses a middleware or a plugin in front of this controller's routes and nowhere else: the controller counterpart of
 * `router.use(...)`, taking one target with no path and no `{ hook }`.
 *
 * Several run in the order written, top to bottom. A function is always a middleware, `(ctx, next)`; an object is read
 * by its members, `handle` for a middleware and `register` for a plugin; a class or a container key is resolved and
 * read the same way. A plugin registers during start-up on the server serving the controller, after that server's
 * routers' plugins, with `context.server` scoped to the controller: what it adds runs in front of this controller's
 * routes, a path relative to the controller, and what it mounts nests under the controller.
 *
 * A controller is declared without knowing which application it will be resolved into, so the configuration there is
 * typed `unknown`. An inline plugin is written as an object: `@Use({ register(context) { ... } })`.
 *
 * ```ts
 * @Use(authentication(g => g.name('admin')))
 * @Controller('/admin')
 * class AdminController {}
 * ```
 *
 * @throws ErrConfiguration when the target is a feature or no target at all.
 */
export function Use(target: HTTPPlugin): (cls: Function, context: ClassDecoratorContext) => void
export function Use<V = Record<never, never>, Conf = Record<never, never>, R = void>(
  target: UsedMiddlewareFn<V, Conf, R>,
): (cls: Function, context: ClassDecoratorContext) => void
export function Use(
  target: InjectionToken<HTTPPlugin> | MiddlewareResolvable,
): (cls: Function, context: ClassDecoratorContext) => void
export function Use(target: MiddlewareTarget): (cls: Function, context: ClassDecoratorContext) => void {
  // The builder's overloads are Use's own, and an overload list takes no union: Use's overloads checked target.
  return (cls, context) => configureRouteGroup(context, cls, spec => spec.use(target as never))
}
