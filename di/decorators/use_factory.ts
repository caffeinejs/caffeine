import type { FactoryContext } from '../factory.js'
import { keyedFactory } from '../internal/core/factory/keyed.js'
import { notNil } from '../internal/util/assert/not_nil.js'
import { Ctor } from '../types.js'
import { extendInjectableAttributes } from './registrar/index.js'

/**
 * Replaces the constructor with a custom factory function for instantiation.
 *
 * The factory is handed a {@link FactoryContext}, which resolves nothing. One that needs dependencies is bound with
 * `toFunction(fn, [deps])`.
 *
 * @param factory - Factory function returning the instance.
 *
 * @example
 * ```ts
 * @UseFactory(() => new UserService({ timeout: 5000 }))
 * @Injectable()
 * class UserService {}
 * ```
 */
export function UseFactory<T>(factory: (ctx: FactoryContext) => T) {
  notNil(factory, `@${UseFactory.name}(): parameter factory is required.`)

  return function (target: Ctor, context: ClassDecoratorContext) {
    extendInjectableAttributes<T>(context.metadata, target, config => config.factory(keyedFactory(factory)))
  }
}
