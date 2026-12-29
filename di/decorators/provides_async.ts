import { Injection, InjectionsFor } from '../injection.js'
import { InjectionToken, NamedToken } from '../key.js'
import { defineProvides } from './_provides.js'

/**
 * Registers what an async method of a `@Configuration` class resolves to. `init()` awaits it, so a dependant receives
 * the value and never the promise.
 *
 * @param name - Registers under this token in place of `key`.
 * @param dependencies - One injection per method parameter, in order.
 */
export function ProvidesAsync<R>(
  key: InjectionToken<R>,
): (target: () => Promise<R>, context: ClassMethodDecoratorContext) => void
export function ProvidesAsync<R, A extends unknown[]>(
  key: InjectionToken<R>,
  dependencies: [...InjectionsFor<A>],
): (target: (...args: A) => Promise<R>, context: ClassMethodDecoratorContext) => void
export function ProvidesAsync<R>(
  key: InjectionToken<R>,
  name: NamedToken<R>,
): (target: () => Promise<R>, context: ClassMethodDecoratorContext) => void
export function ProvidesAsync<R, A extends unknown[]>(
  key: InjectionToken<R>,
  name: NamedToken<R>,
  dependencies: [...InjectionsFor<A>],
): (target: (...args: A) => Promise<R>, context: ClassMethodDecoratorContext) => void
export function ProvidesAsync(
  key: InjectionToken<any>,
  nameOrDependencies?: Injection[] | NamedToken<any>,
  dependencies?: Injection[],
) {
  return defineProvides(ProvidesAsync.name, true, key, nameOrDependencies, dependencies)
}
