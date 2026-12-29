import { ErrInvalidDecorator } from '../errors.js'
import type { FactoryContext } from '../factory.js'
import type { Injection, ResolveInjection } from '../injection.js'
import { functionFactory } from '../internal/core/factory/function_closure.js'
import { keyedFactory } from '../internal/core/factory/keyed.js'
import { notNil } from '../internal/util/assert/not_nil.js'
import { errMessage } from '../internal/util/errutil/index.js'
import { Ctor } from '../types.js'
import { extendInjectableAttributes } from './registrar/index.js'

/**
 * Builds the component with an async factory instead of the constructor, and `init()` awaits it. The component has to
 * be singleton or refresh scoped.
 *
 * @param injections - One per factory parameter, in order, in place of the constructor's. A parameter with a default
 *   may go without.
 * @throws {@link ErrInvalidDecorator} when `injections` has fewer entries than the factory has parameters.
 *
 * @example
 * ```ts
 * @UseAsyncFactory(async (config: AppConfig) => new UserService(await Database.connect(config.url)), [AppConfig])
 * @Injectable()
 * class UserService {
 *   constructor(readonly db?: Database) {}
 * }
 * ```
 */
export function UseAsyncFactory<T>(
  factory: (ctx: FactoryContext) => Promise<T>,
): (target: Ctor, context: ClassDecoratorContext) => void
export function UseAsyncFactory<const I extends readonly Injection<any>[], T>(
  factory: (...args: { [P in keyof I]: ResolveInjection<I[P]> }) => Promise<T>,
  injections: I,
): (target: Ctor, context: ClassDecoratorContext) => void
export function UseAsyncFactory<T>(
  factory: (...args: any[]) => Promise<T>,
  injections?: readonly Injection[],
): (target: Ctor, context: ClassDecoratorContext) => void {
  notNil(factory, `@${UseAsyncFactory.name}(): parameter factory is required.`)

  // Here, not in the decorator: every decorator expression of a class runs before any decorator applies, so nothing of
  // the class is registered when the list is refused.
  // At least one per parameter the function counts: one with a default, or a rest parameter, takes an extra one.
  if (injections !== undefined && injections.length < factory.length) {
    throw new ErrInvalidDecorator(
      errMessage(
        `Cannot use @${UseAsyncFactory.name}: its factory has ${factory.length} parameter(s) but only ${injections.length} injection(s) were provided`,
      )
        .solutions(`Give @${UseAsyncFactory.name} an injection for every factory parameter, in order`)
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }

  return function (target: Ctor, context: ClassDecoratorContext) {
    if (injections === undefined) {
      extendInjectableAttributes<T>(context.metadata, target, config =>
        config.async(true).factory(keyedFactory(factory)),
      )
      return
    }

    extendInjectableAttributes<T>(context.metadata, target, config =>
      config.async(true).factory(functionFactory(factory), injections),
    )
  }
}
