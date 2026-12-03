import type { Ctor, InjectionToken } from '@caffeinejs/di'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginFactory, HTTPSetupContext } from '../../plugin.js'
import type { RequestHookName } from '../lifecycle/lifecycle.js'

/**
 * Optional preferred hook for a middleware, when `use()` does not pass `{ hook }`: a request hook point
 * (`RequestHookName`).
 *
 * Omit it and the middleware runs at `onRequest`. On a class, declare it as a static getter. On a function, set it as a
 * property. A name that is not a request hook point is refused at start-up.
 */
export const kMiddlewareHook = Symbol('@caffeinejs/http:middlewareHook')

/**
 * Continues the rest of the pipeline, or fails it.
 *
 * `next()` runs the remaining middlewares of this hook. `next(err)` skips the rest and fails. To answer the
 * request from the middleware itself, write with `ctx.body()` and do not call `next`.
 *
 * Calling it twice in one middleware is a bug, not a fallback, and throws.
 */
export type Next = (err?: Error) => void

/**
 * Builds a middleware at start-up from the setup context: the configuration, the container and the logger. What
 * `useFn` takes with a path or `{ hook }`.
 *
 * `config` is the live handle, so `config.someSetting` reads the current tree. A later refresh does not rebuild
 * the middleware.
 */
export type MiddlewareFactory<C = unknown> = (
  context: HTTPSetupContext<C>,
) => MiddlewareFn | UsedMiddleware<C> | Promise<MiddlewareFn | UsedMiddleware<C>>

export type MiddlewarePath = string | readonly string[]

/** Where `use()` runs a middleware: a request hook point, `onRequest` when left out. */
export interface MiddlewareOptions {
  hook?: RequestHookName
}

/**
 * The functional form of a middleware. Call `next` to continue; omit it to short-circuit.
 *
 * `V` names what the middleware reads and writes through `ctx.vars`, and `C` what `ctx.config` carries:
 *
 * ```ts
 * const tenancy: MiddlewareFn<{ tenant: Tenant }> = (ctx, next) => {
 *   ctx.vars.set('tenant', resolve(ctx))
 *   next()
 * }
 * ```
 *
 * To run at a later hook, set {@link kMiddlewareHook} on the function. `{ hook }` on `use()` overrides it.
 */
export type MiddlewareFn<V = Record<never, never>, C = Record<never, never>> = (ctx: IContext<V, C>, next: Next) => void

/**
 * The class form of a middleware, which is what a middleware with dependencies should be: bind it in the
 * container and register it by class or key, and the container injects it.
 *
 * ```ts
 * class Tagger implements Middleware {
 *   static get [kMiddlewareHook](): MiddlewareHook {
 *     return 'onBeforeHandler'
 *   }
 *
 *   handle(ctx: IContext, next: Next) {
 *     ctx.header('x-tag', '1')
 *     next()
 *   }
 * }
 *
 * app.use(Tagger)
 * ```
 *
 * The static getter is optional; without it the class runs at `onRequest`.
 * `{ hook }` on `use()` overrides {@link kMiddlewareHook}.
 */
export interface Middleware<V = Record<never, never>, C = Record<never, never>> {
  handle(ctx: IContext<V, C>, next: Next): void
}

/**
 * A middleware object as `use()` takes one. `C` is the configuration a `register` beside `handle` is handed, which
 * runs at start-up as a plugin's does; `handle` keeps {@link Middleware}'s defaults.
 */
export type UsedMiddleware<C = unknown> = Middleware & Partial<HTTPPlugin<C>>

export type MiddlewareResolvable<C = unknown> = UsedMiddleware<C> | InjectionToken<UsedMiddleware<C>>

/** What the implementations of `use`, `useFn`, `@Use` and `RouteGroupBuilder.use` are handed. */
export type MiddlewareTarget<C = unknown> =
  | MiddlewareFn
  | MiddlewareResolvable<C>
  | HTTPPlugin<C>
  | InjectionToken<HTTPPlugin<C>>
  | HTTPPluginFactory<C>

// What a middleware never returns: a function handed to `use()` that returns one of these was meant for `useFn()`.
type SetupResult = { register: unknown } | { handle: unknown } | ((...args: never[]) => unknown)
// `any` is what an untyped library returns: taken as a middleware's, as `void` takes it.
type ReturnsSetupResult<R> = 0 extends 1 & R
  ? false
  : [R] extends [never]
    ? false
    : R extends SetupResult
      ? true
      : false

/**
 * A `(ctx, next)` function as `use()` takes one. A function that returns a plugin, a middleware or a function is
 * refused by the compiler: `use()` takes a function as a middleware, and `useFn()` builds from the setup context.
 */
export type UsedMiddlewareFn<V, C, R> = ((ctx: IContext<V, C>, next: Next) => R) &
  (true extends ReturnsSetupResult<Awaited<R>>
    ? 'This function returns a plugin or a middleware: use() takes a function as a middleware. Build from the setup context with useFn()'
    : unknown)

/** Whether `value` is a `{ hook }` options object rather than a middleware. */
export function isMiddlewareOptions(value: unknown): value is MiddlewareOptions {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  // `register` first: a plugin's `handle` may be a getter that needs it to have run.
  if (isPluginInstance(value) || isMiddlewareInstance(value)) {
    return false
  }
  const keys = Object.keys(value)
  return keys.every(key => key === 'hook')
}

/**
 * Reads what a `use(...)` or `useFn(...)` call was given: a path or none, then the middleware, then `{ hook }`.
 *
 * A string no middleware follows is a container key, not a path.
 */
export function parseUse(
  pathOrTarget: unknown,
  targetOrOptions: unknown,
  options: MiddlewareOptions | undefined,
): { path: MiddlewarePath | undefined; target: unknown; hook?: RequestHookName } {
  const asPath =
    Array.isArray(pathOrTarget) ||
    (typeof pathOrTarget === 'string' && targetOrOptions !== undefined && !isMiddlewareOptions(targetOrOptions))

  if (asPath) {
    return {
      path: pathOrTarget as MiddlewarePath,
      target: targetOrOptions,
      hook: options?.hook,
    }
  }

  return {
    path: undefined,
    target: pathOrTarget,
    hook: isMiddlewareOptions(targetOrOptions) ? targetOrOptions.hook : undefined,
  }
}

/** Whether `ref` is a middleware class rather than a plain middleware function. */
export function isMiddlewareClass(ref: unknown): ref is Ctor<Middleware> {
  return (
    typeof ref === 'function' && typeof (ref as { prototype?: { handle?: unknown } }).prototype?.handle === 'function'
  )
}

/** Whether `ref` is an already-constructed middleware. */
export function isMiddlewareInstance(ref: unknown): ref is Middleware {
  return typeof ref === 'object' && ref !== null && typeof (ref as Middleware).handle === 'function'
}

/** Whether `ref` is an object with a `register` method: a plugin, whatever else it is. */
export function isPluginInstance(ref: unknown): ref is HTTPPlugin {
  return typeof ref === 'object' && ref !== null && typeof (ref as HTTPPlugin).register === 'function'
}
