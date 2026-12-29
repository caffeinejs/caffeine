import { Ctor, ErrInvalidDecorator, Injectable, Injection, Tag, type InjectionsFor } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { CatchMetadata, kErrorHandler } from '../core/error/index.js'
import { configureControllerErrorHandler } from './registrar/registrar.js'

/** Without dependencies: a handler class whose constructor needs none, or a controller method. */
type CatchDecorator = {
  (target: Ctor<unknown, []>, context: ClassDecoratorContext): void
  (target: Function, context: ClassMethodDecoratorContext): void
}

/** Dependencies apply to a handler class only — a `@Catch` method takes error types and nothing else. */
type CatchClassDecorator<A extends unknown[]> = (target: Ctor<unknown, A>, context: ClassDecoratorContext) => void

/**
 * Declares the errors a handler class, or a controller's method, renders, subclasses included. A class renders nothing
 * until `.errorHandling(e => e.globalHandlers(...))` or `@CatchWith` names it.
 *
 * @param dependencies - What the constructor injects, for a class only.
 * @throws ErrInvalidDecorator when no error type is given, or when a method is handed dependencies.
 *
 * @example
 * ```ts
 * @Catch([ErrHTTPNotFound, ErrHTTPGone], [PetRepository])
 * class MissingPetHandler implements ErrorHandler<ErrHTTPNotFound | ErrHTTPGone> { ... }
 *
 * @Controller('/pets')
 * class PetsController {
 *   @Catch(ErrHTTPNotFound)
 *   handleNotFound(ctx: IContext, error: ErrHTTPNotFound) { ctx.status(404).body({ error: error.message }) }
 * }
 * ```
 */
export function Catch(errors: Ctor<Error> | Ctor<Error>[]): CatchDecorator
export function Catch<A extends unknown[]>(
  errors: Ctor<Error> | Ctor<Error>[],
  dependencies: [...InjectionsFor<A>],
): CatchClassDecorator<A>
export function Catch(errors: Ctor<Error> | Ctor<Error>[], dependencies?: Injection[]) {
  const errorTypes = Array.isArray(errors) ? [...errors] : [errors]
  if (errorTypes.length === 0) {
    throw new ErrInvalidDecorator(
      errMessage(`@${Catch.name}() requires at least one error type`)
        .reference('@caffeinejs/di', ErrInvalidDecorator)
        .build(),
    )
  }

  return (target: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === 'method') {
      if (dependencies !== undefined) {
        throw new ErrInvalidDecorator(
          errMessage(
            `@${Catch.name}() on method "${String(context.name)}" only accepts error types: ` +
              'dependencies apply to handler classes',
          )
            .reference('@caffeinejs/di', ErrInvalidDecorator)
            .build(),
        )
      }

      configureControllerErrorHandler(context, errorTypes)

      return
    }

    // The positional check lives on this function's overloads. Inside the implementation the list has widened
    // back to `Injection[]`, exactly as it has inside `@Injectable`'s own implementation, so the call is cast.
    const injectable = Injectable as (
      dependencies: Injection[],
    ) => (target: Ctor, context: ClassDecoratorContext) => void
    const metadata: CatchMetadata = { errors: errorTypes }

    injectable(dependencies ?? [])(target as Ctor, context)
    Tag(kErrorHandler, metadata)(target as Ctor, context)
  }
}
