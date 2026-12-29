import { Injection, InjectionsFor } from '../injection.js'
import { InjectionToken, NamedToken } from '../key.js'
import { defineProvides } from './_provides.js'

/**
 * Registers what a method of a `@Configuration` class returns. The method must be synchronous: `@ProvidesAsync` takes
 * one that returns a promise.
 *
 * @param name - Registers under this token in place of `key`.
 * @param dependencies - One injection per method parameter, in order.
 *
 * @example
 * ```ts
 * @Configuration()
 * class AppConfig {
 *   @Provides(HTTPClient, [Settings])
 *   httpClient(settings: Settings): HTTPClient {
 *     return new HTTPClient(settings.baseURL)
 *   }
 * }
 * ```
 */
export function Provides<R>(key: InjectionToken<R>): (target: () => R, context: ClassMethodDecoratorContext) => void
export function Provides<R, A extends unknown[]>(
  key: InjectionToken<R>,
  dependencies: [...InjectionsFor<A>],
): (target: (...args: A) => R, context: ClassMethodDecoratorContext) => void
export function Provides<R>(
  key: InjectionToken<R>,
  name: NamedToken<R>,
): (target: () => R, context: ClassMethodDecoratorContext) => void
export function Provides<R, A extends unknown[]>(
  key: InjectionToken<R>,
  name: NamedToken<R>,
  dependencies: [...InjectionsFor<A>],
): (target: (...args: A) => R, context: ClassMethodDecoratorContext) => void
export function Provides(
  key: InjectionToken<any>,
  nameOrDependencies?: Injection[] | NamedToken<any>,
  dependencies?: Injection[],
) {
  return defineProvides(Provides.name, false, key, nameOrDependencies, dependencies)
}
