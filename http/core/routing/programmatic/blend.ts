import { Router } from './programmatic.js'
import type { ConfigOf, DepsOf, HookVarsOf, RoutesOf } from './types.js'

/**
 * Combines routers into one, carrying every route they declare in its type. It adds no path of its own: to put the
 * routes under a prefix, mount them with `new Router('/api').mount(list, add)`.
 *
 * @example
 * ```ts
 * const pets = new Router('/pets')
 * const list = pets.get('/').handler(() => repository.all())
 * const add = pets.post('/').handler(ctx => repository.add(ctx.req.body()))
 *
 * export const petsRouter = blend(list, add)
 * ```
 */
export function blend<const RS extends ReadonlyArray<Router<any, any, any, any, any>>>(
  ...routers: RS
): Router<HookVarsOf<RS[number]>, ConfigOf<RS[number]>, DepsOf<RS[number]>, '', RoutesOf<RS[number]>> {
  // The mount re-bases under the empty path, which is the identity — a step the compiler will not take on its own
  // while the routes are still a type parameter.
  return new Router<HookVarsOf<RS[number]>, ConfigOf<RS[number]>, DepsOf<RS[number]>, '', never>().mount(
    ...routers,
  ) as unknown as Router<HookVarsOf<RS[number]>, ConfigOf<RS[number]>, DepsOf<RS[number]>, '', RoutesOf<RS[number]>>
}
