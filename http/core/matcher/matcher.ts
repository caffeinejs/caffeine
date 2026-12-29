import type { ConstraintStrategy } from '../constraints/constraints.js'
import { ErrCaffeineWebApplication } from '../error/common.js'

/** Constraint values derived from the request, matched against a route's own. */
export type DerivedConstraints = Readonly<Record<string, unknown>>

/** The route a request names, as a {@link RouteMatcher} found it. */
export interface RouteMatch<S> {
  readonly store: S
  /** Parameter values by name, each its segment decoded whole; a wildcard's under `*`. */
  readonly params: Readonly<Record<string, string | undefined>>
}

/** Finds the route a request names. The engine registers every route before the first match. */
export interface RouteMatcher<S> {
  /**
   * Registers a route. `path` is written in Caffeine's route syntax, as `parseRoutePattern` reads it, and nothing has
   * checked it: refuse one that is malformed or that the matcher cannot register.
   *
   * @throws ErrRouteConflict when a route of `method` already matches `path` under these constraints.
   * @throws ErrConfiguration when `path` or `method` is not one the matcher can register.
   */
  add(method: string, path: string, constraints: DerivedConstraints | undefined, store: S): void

  /**
   * The route the request path names, `null` when none matches. `path` is `ctx.req.path`, already decoded but for its
   * reserved characters: match the segments as given, and never decode the whole path again.
   */
  match(method: string, path: string, constraints: DerivedConstraints | undefined): RouteMatch<S> | null
}

/**
 * Builds the matcher of one server from its custom constraint strategies. Every matcher implements the two built-in
 * constraints, `version` and `host`; a strategy of either name replaces it.
 */
export type RouteMatcherFactory = <S>(strategies: readonly ConstraintStrategy<unknown>[]) => RouteMatcher<S>

/**
 * Thrown for a route when another already matches its method and path under the same constraints. A custom
 * {@link RouteMatcher} throws it for the same case.
 */
export class ErrRouteConflict extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_ROUTE_CONFLICT')
    this.name = 'ErrRouteConflict'
  }
}
