import type { BaseGuard, GuardDenial, GuardOutcome } from '@caffeinejs/application/framework'
import { Ctor, type InjectionToken, type ObjectInjectionSpec } from '@caffeinejs/di'

import type { IContext } from '../../context.js'
import { ErrHTTPForbidden, ErrHTTPUnauthorized } from '../error/http.js'

export class GuardResult implements GuardOutcome {
  constructor(
    readonly ok: boolean,
    readonly reason: string,
    readonly unauthenticated?: boolean,
  ) {}

  static ok(): GuardResult {
    return new GuardResult(true, '')
  }

  static deny(reason: string): GuardResult {
    return new GuardResult(false, reason)
  }

  /** Denies with 401, for a caller that is not authenticated. */
  static unauthenticated(reason: string): GuardResult {
    return new GuardResult(false, reason, true)
  }
}

export type GuardReturn = boolean | GuardResult | Promise<boolean | GuardResult>

export interface GuardTarget {
  /** The class that declared the route, `undefined` for a route no class declares. */
  readonly clazz?: Ctor<unknown>
  readonly handler: string | symbol
}

export interface GuardInput {
  /** Always `'http'`. A guard that also implements another transport's guard interface narrows on it. */
  readonly kind: 'http'
  context: IContext
  target: GuardTarget
}

/**
 * Decides whether a request goes on: `true` continues, `false` denies with 403 and {@link GuardResult.unauthenticated}
 * with 401. The body `context.req.body()` returns has not been validated yet.
 */
export interface Guard extends BaseGuard<GuardInput> {
  guard(input: GuardInput): GuardReturn
}

/** A {@link Guard} written as a function. `deps` is what its router or route injects, `undefined` when neither does. */
export type GuardFunction<V = Record<never, never>, C = Record<never, never>, D = undefined> = (
  ctx: IContext<V, C>,
  deps: D,
) => GuardReturn

/** What a list of guards holds: the container key of a {@link Guard}, or a {@link GuardFunction}. */
export type GuardRef<V = Record<never, never>, C = Record<never, never>, D = undefined> =
  | InjectionToken<Guard>
  | GuardFunction<V, C, D>

/** A guard function as a route carries it, with the dependencies it is called with. */
export class FunctionGuard implements Guard {
  /**
   * @param injection - What its router or route had injected when the function was added.
   * @param deps - What the function is handed.
   */
  constructor(
    readonly fn: GuardFunction<any, any, any>,
    readonly injection?: ObjectInjectionSpec,
    readonly deps?: unknown,
  ) {}

  guard({ context }: GuardInput): GuardReturn {
    return this.fn(context, this.deps)
  }
}

/** What a route spec holds for each guard. */
export type RouteGuard = InjectionToken<Guard> | FunctionGuard

/** The guards in the form a route spec holds. */
export function toRouteGuards(
  refs: readonly (GuardRef<any, any, any> | FunctionGuard)[],
  injection?: ObjectInjectionSpec,
): RouteGuard[] {
  return refs.map(ref => (isGuardFunction(ref) ? new FunctionGuard(ref, injection) : ref))
}

// A class is a container key. Its `prototype` is the one that cannot be written: a function's can, and an arrow function
// has none.
function isGuardFunction(ref: GuardRef<any, any, any> | FunctionGuard): ref is GuardFunction<any, any, any> {
  return typeof ref === 'function' && Object.getOwnPropertyDescriptor(ref, 'prototype')?.writable !== false
}

const RESOURCE_FORBIDDEN = 'Resource forbidden'

export const httpGuardDenial: GuardDenial = (outcome, reason) =>
  outcome === 'unauthenticated'
    ? new ErrHTTPUnauthorized(reason || undefined)
    : new ErrHTTPForbidden(reason || RESOURCE_FORBIDDEN)
