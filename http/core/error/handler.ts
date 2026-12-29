import { Container, Ctor, InjectionToken, Provider } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import { IContext } from '../../context.js'
import { ActionResult } from '../../response.js'
import type { CatchByMap } from '../routing/route.js'
import { ErrConfiguration } from './common.js'

export const kErrorHandler = Symbol('caffeine:http:error_handler')

/** The error types a handler class declares with `@Catch`. */
export interface CatchMetadata {
  errors: Ctor<Error>[]
}

/**
 * The value mapped to the error's class, or else to the nearest base class that has one; `undefined` when none does.
 */
export function resolveByErrorChain<T>(map: Map<Ctor<Error>, T>, error: Error): T | undefined {
  let ctor: Function | undefined = error.constructor
  while (ctor && ctor !== Function.prototype) {
    const value = map.get(ctor as Ctor<Error>)
    if (value !== undefined) {
      return value
    }

    ctor = Object.getPrototypeOf(ctor) as Function | undefined
  }

  return undefined
}

/**
 * Renders a response for the errors its `@Catch(...)` declares, subclasses included. Answer through `ctx` or return a
 * value, as a route handler does; enrol it with `globalHandlers(...)` or `@CatchWith(...)`.
 */
export interface ErrorHandler<E extends Error> {
  // A method rather than a property of function type: a method's parameter is compared bivariantly, which is what
  // keeps an `ErrorHandler<ErrHTTPNotFound>` assignable to the `ErrorHandler<Error>` every map here holds.
  handle(ctx: IContext, error: E): Promise<ActionResult> | ActionResult
}

/** An error handler class, or the name `@Named` gave it. */
export type ErrorHandlerRef = InjectionToken<ErrorHandler<Error>>

// ErrorHandlerProvider holds the mapping of error types to their handlers.
// It's used to resolve the most specific handler for an error by walking its prototype chain.
export class ErrorHandlerProvider {
  constructor(private readonly handlers: Map<Ctor<Error>, Provider<ErrorHandler<Error>>>) {}

  /** The handler for the error's class, or else for the nearest base class that has one. */
  provide(error: Error): Provider<ErrorHandler<Error>> | undefined {
    return resolveByErrorChain(this.handlers, error)
  }
}

/** How {@link buildCatchByMap} names what it is resolving, so a failure points at the call that declared it. */
export interface CatchByOwner {
  /** What named the handlers, e.g. a controller class or `the application`. */
  owner: string
  /** The declaration a diagnostic tells the reader to look at, e.g. `"@CatchWith"`. */
  declaredBy: string
}

/**
 * Resolves error handler references into a map of error type to handler provider.
 *
 * @throws ErrConfiguration when a reference has no binding, is not decorated with `@Catch`, or handles an error type
 *   another reference in the same list already handles.
 */
export function buildCatchByMap(
  // Only what resolving a reference needs, so both callers fit: the error handling feature as it bootstraps, and route
  // compilation, handed the whole container.
  container: Pick<Container, 'getBinding' | 'wrapBinding'>,
  refs: readonly ErrorHandlerRef[] | undefined,
  { owner, declaredBy }: CatchByOwner,
): CatchByMap | undefined {
  if (!refs?.length) {
    return undefined
  }

  const map: CatchByMap = new Map()
  const owners = new Map<Ctor<Error>, string>()

  for (const ref of refs) {
    const name = typeof ref === 'function' ? ref.name : String(ref)
    const binding = container.getBinding(ref)
    if (!binding) {
      throw new ErrConfiguration(
        errMessage(`Cannot resolve error handler "${name}" referenced by "${owner}": no binding registered`)
          .solutions(
            `Decorate "${name}" with "@Catch(ErrorType)" so it is registered in the container`,
            'Make sure the handler module is imported by the application',
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    const meta = binding.tags.get(kErrorHandler) as CatchMetadata | undefined
    if (!meta) {
      throw new ErrConfiguration(
        errMessage(`Cannot use "${name}" as an error handler in "${owner}": it is not decorated with "@Catch"`)
          .solutions(`Decorate "${name}" with "@Catch(ErrorType)" to declare the errors it handles`)
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    const provider = container.wrapBinding<ErrorHandler<Error>>(binding)
    for (const errorType of meta.errors) {
      const previous = owners.get(errorType)
      if (previous !== undefined) {
        throw new ErrConfiguration(
          errMessage(
            `Ambiguous ${declaredBy} in "${owner}": both "${previous}" and "${name}" handle "${errorType.name}"`,
          )
            .solutions(`Keep a single handler for "${errorType.name}" in "${owner}"`)
            .reference('@caffeinejs/http', ErrConfiguration)
            .build(),
        )
      }

      owners.set(errorType, name)
      map.set(errorType, provider)
    }
  }

  return map
}
