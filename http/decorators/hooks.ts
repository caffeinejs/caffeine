import { ErrInvalidDecorator } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type {
  OnBeforeSerializationHook,
  OnBeforeValidationHook,
  OnErrorHook,
  OnRequestHook,
  OnSendHook,
  RequestHook,
  RequestHookName,
  RequestHooks,
} from '../core/lifecycle/lifecycle.js'
import { defineClassOrMemberDecorator } from './_decorator_util.js'
import {
  configureControllerHook,
  configureRoute,
  configureRouteGroup,
  hookDecoratorName,
} from './registrar/registrar.js'

type MethodDecorator = (target: Function, context: ClassMethodDecoratorContext) => void
type ClassOrMethodDecorator = (target: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext) => void

function hookDecorator<K extends RequestHookName>(point: K, fns: readonly RequestHooks[K][]): ClassOrMethodDecorator {
  // Decorators apply bottom-up: prepending keeps the order a reader sees them in.
  const withFunctions = defineClassOrMemberDecorator(
    (target, context) => configureRouteGroup(context, target, spec => spec.prependHooks(point, fns)),
    context => configureRoute(context, spec => spec.name(context.name).prependHooks(point, fns)),
  )

  return (target: unknown, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (fns.length > 0) {
      withFunctions(target as Function, context)
    } else if (context.kind === 'class') {
      const name = hookDecoratorName(point)
      throw new ErrInvalidDecorator(
        errMessage(`Cannot use @${name}() on a class: it names no hook to run`)
          .solutions(`Pass the hook: @${name}(fn)`)
          .reference('@caffeinejs/di', ErrInvalidDecorator)
          .build(),
      )
    } else {
      configureControllerHook(context, point)
    }
  }
}

/**
 * Runs once the route is matched, before the handler: `@OnRequest()` on a controller method makes the method the
 * hook for every route of the controller; `@OnRequest(fn)` on the controller or a route installs `fn` there.
 *
 * ```ts
 * // With `started: number` declared on ContextVariableMap.
 * @Controller('/pets')
 * @OnRequest(ctx => { ctx.vars.set('started', performance.now()) })
 * class PetsController {
 *   @OnRequest()
 *   tenant(ctx: IContext) { ... }
 * }
 * ```
 *
 * It may return a function the rest of the request runs in: see {@link OnRequestHook}. A method that does declares
 * `RequestWrapper` as its return type, which checks that function: the decorator does not.
 *
 * @throws ErrInvalidDecorator for `@OnRequest()` on a class, which names no hook.
 */
export function OnRequest(): MethodDecorator
export function OnRequest(fn: OnRequestHook, ...fns: OnRequestHook[]): ClassOrMethodDecorator
export function OnRequest(...fns: OnRequestHook[]): ClassOrMethodDecorator {
  return hookDecorator('onRequest', fns)
}

/**
 * Runs once the body is read, before the request is validated, and may replace the body with what it returns: see
 * {@link OnBeforeValidationHook}. Forms as {@link OnRequest}.
 */
export function OnBeforeValidation(): MethodDecorator
export function OnBeforeValidation(fn: OnBeforeValidationHook, ...fns: OnBeforeValidationHook[]): ClassOrMethodDecorator
export function OnBeforeValidation(...fns: OnBeforeValidationHook[]): ClassOrMethodDecorator {
  return hookDecorator('onBeforeValidation', fns)
}

/** Runs right before the handler. Forms as {@link OnRequest}. */
export function OnBeforeHandler(): MethodDecorator
export function OnBeforeHandler(fn: RequestHook, ...fns: RequestHook[]): ClassOrMethodDecorator
export function OnBeforeHandler(...fns: RequestHook[]): ClassOrMethodDecorator {
  return hookDecorator('onBeforeHandler', fns)
}

/**
 * Runs right before a value is written as JSON, whoever answered with it, and may replace that value with what
 * it returns: see {@link OnBeforeSerializationHook}. Forms as {@link OnRequest}.
 */
export function OnBeforeSerialization(): MethodDecorator
export function OnBeforeSerialization(
  fn: OnBeforeSerializationHook,
  ...fns: OnBeforeSerializationHook[]
): ClassOrMethodDecorator
export function OnBeforeSerialization(...fns: OnBeforeSerializationHook[]): ClassOrMethodDecorator {
  return hookDecorator('onBeforeSerialization', fns)
}

/**
 * Runs once the request is answered, before the answer goes out: may write the status and headers, and replace the
 * body (`undefined` keeps it, `null` sends none). Forms as {@link OnRequest}.
 */
export function OnSend(): MethodDecorator
export function OnSend(fn: OnSendHook, ...fns: OnSendHook[]): ClassOrMethodDecorator
export function OnSend(...fns: OnSendHook[]): ClassOrMethodDecorator {
  return hookDecorator('onSend', fns)
}

/** Runs once the answer has left, not for an aborted request. Forms as {@link OnRequest}. */
export function OnResponse(): MethodDecorator
export function OnResponse(fn: RequestHook, ...fns: RequestHook[]): ClassOrMethodDecorator
export function OnResponse(...fns: RequestHook[]): ClassOrMethodDecorator {
  return hookDecorator('onResponse', fns)
}

/** Runs when the request fails, before the error handlers answer it; it cannot handle it. Forms as {@link OnRequest}. */
export function OnError(): MethodDecorator
export function OnError(fn: OnErrorHook, ...fns: OnErrorHook[]): ClassOrMethodDecorator
export function OnError(...fns: OnErrorHook[]): ClassOrMethodDecorator {
  return hookDecorator('onError', fns)
}

/**
 * Runs when a request ends before its answer has left whole, in place of {@link OnResponse}. It runs at once, while the
 * handler or an `onRequest` hook may still run: release what a request holds in {@link OnRequestEnd}. Forms as
 * {@link OnRequest}.
 */
export function OnRequestAborted(): MethodDecorator
export function OnRequestAborted(fn: RequestHook, ...fns: RequestHook[]): ClassOrMethodDecorator
export function OnRequestAborted(...fns: RequestHook[]): ClassOrMethodDecorator {
  return hookDecorator('onRequestAborted', fns)
}

/**
 * Runs last for every request, after {@link OnResponse} or {@link OnRequestAborted}. A handler that timed out, answered
 * early or was cut may still be running. Forms as {@link OnRequest}.
 */
export function OnRequestEnd(): MethodDecorator
export function OnRequestEnd(fn: RequestHook, ...fns: RequestHook[]): ClassOrMethodDecorator
export function OnRequestEnd(...fns: RequestHook[]): ClassOrMethodDecorator {
  return hookDecorator('onRequestEnd', fns)
}
