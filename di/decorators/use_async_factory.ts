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
 * Replaces the constructor with an async factory function. The container awaits the result, after every async binding
 * its injections reach.
 * Note that async provided bindings can only be singleton or refresh scoped.
 *
 * Without `injections` the factory is handed a {@link FactoryContext}, which resolves nothing; with them, one argument
 * per injection, in order, typed from the list. They replace the constructor's injections, whichever side of
 * `@Injectable` it is written on.
 *
 * @param factory - Async factory function returning a promise of the instance.
 * @param injections - One injection per parameter, in order: one for each parameter the function counts is
 *   required, and a parameter with a default may take one too.
 * @throws {@link ErrInvalidDecorator} when `injections` has fewer entries than the factory has parameters, before any
 * decorator of the class applies.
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
