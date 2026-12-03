import { kFeatureName } from '@caffeinejs/application'
import { errMessage } from '@caffeinejs/std/err'

import { ErrConfiguration } from '../error/common.js'
import type { RequestHookName } from '../lifecycle/lifecycle.js'
import { configurationError, kindOf } from '../server/error.js'
import { ErrPipelineSealed } from './errors.js'
import type { MiddlewareFn, MiddlewarePath } from './middleware.js'

/** One middleware as the engine installs it: resolved, and placed. */
export interface ResolvedMiddleware {
  /** Where it applies, or `undefined` for every request. */
  readonly path: MiddlewarePath | undefined
  /**
   * The hook `use()` named, else the middleware's own `kMiddlewareHook` hint, else `undefined` for the default,
   * `onRequest`. The engine refuses a hint that is not a request hook point.
   */
  readonly hook: string | undefined
  readonly handle: MiddlewareFn
}

/** One `use()`, `useFn()` or `on…` method call of a place, as written. */
export interface UseEntry {
  readonly path: MiddlewarePath | undefined
  readonly hook: RequestHookName | undefined
  readonly target: unknown
  /** Written by `useFn()`: the target is a function to run with the setup context. */
  readonly factory: boolean
}

/**
 * Checks one entry at the call and copies its path.
 *
 * @throws ErrConfiguration when a path is not a literal prefix, the target is a feature or no target at all, or
 *   `useFn` was given something that is not a function.
 */
export function useEntry(
  path: MiddlewarePath | undefined,
  target: unknown,
  hook: RequestHookName | undefined,
  factory: boolean,
): UseEntry {
  if (path !== undefined) {
    assertLiteralPrefixes(path)
  }

  const verb = factory ? 'useFn' : 'use'
  const feature =
    typeof target === 'object' && target !== null ? (target as { [kFeatureName]?: unknown })[kFeatureName] : undefined
  if (typeof feature === 'string') {
    throw configurationError(
      `Cannot register feature "${feature}" with ${verb}(...): a feature is not a server plugin`,
      'Install a feature with ".install(...)", at any position in the chain',
    )
  }

  const got = target === undefined ? 'undefined' : kindOf(target)
  if (target === undefined || target === null || ['boolean', 'number', 'bigint'].includes(typeof target)) {
    throw configurationError(
      `Cannot register ${got} with ${verb}(...): it is not a middleware or a plugin`,
      'Pass a (ctx, next) function, an object with "handle" or "register", a class or a container key',
    )
  }

  if (factory && typeof target !== 'function') {
    throw configurationError(
      `Cannot register ${got} with useFn(...): it takes a function of the setup context`,
      'Pass a middleware or a plugin to "use(...)"',
    )
  }

  // A copy of what was checked: the caller's list may change after this call.
  return { path: typeof path === 'object' ? [...path] : path, hook, target, factory }
}

/**
 * A server's `use()`, `useFn()` and `on…` method entries in the order written, sealed once its server resolves them.
 */
export class UseList {
  readonly #entries: UseEntry[] = []
  #sealed = false

  /** @throws ErrPipelineSealed once sealed. */
  add(entry: UseEntry): this {
    if (this.#sealed) {
      throw new ErrPipelineSealed()
    }

    this.#entries.push(entry)
    return this
  }

  /** Seals the list and returns its entries. */
  seal(): readonly UseEntry[] {
    this.#sealed = true
    return this.#entries
  }
}

// A middleware path is matched as a literal prefix on whole segments: route syntax in it, or a "?" or "#" no request
// path holds, could never match, and would leave the middleware silently skipped.
function assertLiteralPrefixes(path: MiddlewarePath): void {
  if (typeof path !== 'string' && path.length === 0) {
    throw new ErrConfiguration(
      errMessage('Cannot add middleware at []: the list of paths is empty')
        .solutions('Leave the path out to cover every request')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  for (const entry of typeof path === 'string' ? [path] : path) {
    if (/[:*(?#]/.test(entry)) {
      throw new ErrConfiguration(
        errMessage(`Cannot add middleware at "${entry}": a middleware path is a literal prefix`)
          .solutions(
            'Use the literal prefix before the parameter, such as "/tenants", and read the value in the middleware',
            'Or add it from a plugin on a Router at the literal prefix, such as "/tenants", whose routes hold the parameter: it then covers that router\'s routes only',
            'Leave the query and fragment out of the path',
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }
  }
}
