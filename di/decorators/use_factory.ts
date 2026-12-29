import type { FactoryContext } from '../factory.js'
import { keyedFactory } from '../internal/core/factory/keyed.js'
import { notNil } from '../internal/util/assert/not_nil.js'
import { Ctor } from '../types.js'
import { extendInjectableAttributes } from './registrar/index.js'

/**
 * Builds the component with a synchronous factory instead of the constructor. A factory that needs dependencies is
 * bound with `toFunction`.
 */
export function UseFactory<T>(factory: (ctx: FactoryContext) => T) {
  notNil(factory, `@${UseFactory.name}(): parameter factory is required.`)

  return function (target: Ctor, context: ClassDecoratorContext) {
    extendInjectableAttributes<T>(context.metadata, target, config => config.factory(keyedFactory(factory)))
  }
}
