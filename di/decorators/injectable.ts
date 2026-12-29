import { ErrInvalidDecorator } from '../errors.js'
import { Injection, InjectionsFor } from '../injection.js'
import { errMessage } from '../internal/util/errutil/index.js'
import { isNamedKey, NamedToken, InjectionToken } from '../key.js'
import { AbstractCtor, Ctor } from '../types.js'
import { Extends } from './extends.js'
import { defineInjectable } from './registrar/index.js'

/**
 * Marks a class as a component the container registers.
 *
 * @param key - A token the class also resolves by.
 * @param dependencies - One injection per constructor parameter, in order.
 *
 * @example
 * ```ts
 * @Injectable([UserRepository, $i.optional(Logger)])
 * class UserService {
 *   constructor(readonly users: UserRepository, readonly logger?: Logger) {}
 * }
 * ```
 */
export function Injectable(): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
export function Injectable<T>(key: NamedToken<T>): (target: Ctor<T, []>, context: ClassDecoratorContext) => void
export function Injectable<A extends unknown[]>(
  dependencies: [...InjectionsFor<A>],
): (target: Ctor<unknown, A>, context: ClassDecoratorContext) => void
export function Injectable<T, A extends unknown[]>(
  key: NamedToken<T>,
  dependencies: [...InjectionsFor<A>],
): (target: Ctor<T, A>, context: ClassDecoratorContext) => void
export function Injectable<T>(keyOrDependencies?: InjectionToken | Injection[], dependencies?: Injection[]) {
  const key = keyOrDependencies !== undefined && !Array.isArray(keyOrDependencies) ? keyOrDependencies : undefined
  const deps = Array.isArray(keyOrDependencies) ? keyOrDependencies : (dependencies ?? [])

  if (key !== undefined && !isNamedKey(key)) {
    throw new ErrInvalidDecorator(
      errMessage(
        `@${Injectable.name} only accepts a string or symbol as a named key: received "${typeof key}" on the decorated class.\n` +
          `To bind this to an abstract class, decorate this class with @${Extends.name}()`,
      )
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }

  return (target: Ctor, context: ClassDecoratorContext) => {
    const parent = Object.getPrototypeOf(target) as Ctor | AbstractCtor
    defineInjectable<T>(context.metadata, target, config => {
      config.type(target).dependencies(deps).names(key)
      if (parent !== Function.prototype) {
        config.extend(parent)
      }
    })
  }
}
