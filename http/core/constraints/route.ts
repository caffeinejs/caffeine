import { RouteOptions } from '../routing/options.js'
import { kVersionHeader, VERSION_CONSTRAINT, type ResolvedRouteConstraint } from './keys.js'

declare module '../routing/options.js' {
  interface RouteOptions {
    /**
     * The constraints the route is matched by, keyed by name and added to those of its groups. `null` drops those of
     * the groups.
     */
    constraints?: Map<string, ResolvedRouteConstraint> | null
  }
}

/**
 * Route options that match a route only when the request carries `value` for the constraint `name`, applied with
 * `.config(...)` on a route or a router. A name other than `version` and `host` needs a strategy in `.server(...)`.
 *
 * @param options - `header` is the request header the constraint reads. Set it, so that `Vary` lists it and no cache
 *   serves one client the answer of another.
 */
export function constraint(name: string, value: unknown, options?: { header?: string }): Partial<RouteOptions> {
  return { constraints: new Map([[name, { value, header: options?.header }]]) }
}

/**
 * Matches the route, or every route of a controller, only when the request carries `value` for the constraint `name`. A
 * name other than `version` and `host` needs a strategy in `.server(...)`.
 *
 * @param options - `header` is the request header the constraint reads. Set it, so that `Vary` lists it and no cache
 *   serves one client the answer of another.
 */
export function Constraint(name: string, value: unknown, options?: { header?: string }) {
  return RouteOptions(constraint(name, value, options))
}

/** Route options that bind routes to an API version, applied with `.config(version(v))`: see {@link Version}. */
export function version(version: string): Partial<RouteOptions> {
  return constraint(VERSION_CONSTRAINT, version, { header: kVersionHeader })
}

/**
 * Binds the route, or every route of a controller, to a semver version, such as `'1.0.0'`, that a request selects with
 * `Accept-Version: 1.x` or `1.0.0`. A request without that header does not match.
 */
export function Version(v: string) {
  return Constraint(VERSION_CONSTRAINT, v, { header: kVersionHeader })
}
