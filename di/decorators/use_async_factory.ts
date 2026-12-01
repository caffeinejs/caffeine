import { ErrInvalidDecorator } from '../errors.js'
import { AsyncFactory, Factory } from '../factory.js'
import type { Injection, ResolveInjection } from '../injection.js'
import { functionFactory } from '../internal/core/factory/function_closure.js'
import { notNil } from '../internal/util/assert/not_nil.js'
import { errMessage } from '../internal/util/errutil/index.js'
import { Ctor } from '../types.js'
import { extendInjectableAttributes } from './registrar/index.js'

/**
 * Replaces the constructor with an async factory function. The container awaits the result, after every async binding
 * its injections reach.
 * Note that async provided bindings can only be singleton or refresh scoped.
 *
 * Without `injections` the factory is handed the resolution context; with them, one argument per injection, in order,
 * typed from the list. They replace the constructor's injections, whichever side of `@Injectable` it is written on.
 *
 * @param factory - Async factory function returning a promise of the instance.
 * @param injections - One injection per factory parameter, in order.
 * @throws ErrInvalidDecorator when `injections` does not match the factory's parameters, before any decorator of the
 * class applies.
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
export function UseAsyncFactory<T>(factory: AsyncFactory<T>): (target: Ctor, context: ClassDecoratorContext) => void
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
  if (injections !== undefined && injections.length !== factory.length) {
    throw new ErrInvalidDecorator(
      errMessage(
        `Cannot use @${UseAsyncFactory.name}: its factory has ${factory.length} parameter(s) but ${injections.length} injection(s) were provided`,
      )
        .solutions(`Give @${UseAsyncFactory.name} one injection per factory parameter, in order`)
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }

  return function (target: Ctor, context: ClassDecoratorContext) {
    if (injections === undefined) {
      extendInjectableAttributes<T>(context.metadata, target, config =>
        config.async(true).factory(factory as unknown as Factory<T>),
      )
      return
    }

    extendInjectableAttributes<T>(context.metadata, target, config =>
      config.async(true).factory(functionFactory(factory), injections),
    )
  }
}
