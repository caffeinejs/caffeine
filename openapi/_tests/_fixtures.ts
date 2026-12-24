import {
  mergeAuthz,
  RouteBuilder,
  routeURL,
  type Route,
  type RouteDetail,
  type RouteGroup,
  type RouteGroupBuilder,
  type RouteGroupDetail,
  type RouteOptions,
} from '@caffeinejs/http'
import { getRouteGroup, registerRouteGroup } from '@caffeinejs/http/decorators/registrar'

import type { OpenAPIOptions } from '../options.js'
import { defaultOpenAPIOptions } from '../options.js'

/**
 * Builds the routes of one group the way a server registers them, without a container or a running application.
 *
 * The generator only ever reads `Route`, so a fixture producing that shape exercises it honestly and keeps a unit test
 * to milliseconds. The integration tests drive a real application instead, which is what proves the fixture and the
 * real thing agree.
 */
export function fixtureRouter(
  path: string,
  configure: (router: RouteGroupBuilder) => void,
  options: { prefix?: string; name?: string; defaultScheme?: string } = {},
): Route<unknown>[] {
  // A fresh class per call: `registerRouteGroup` is get-or-create and `routes()` appends, so a shared key would
  // accumulate the routes of every previous fixture.
  const name = options.name ?? 'FixtureController'
  const key = { [name]: class {} }[name] as unknown as Function

  registerRouteGroup(key, router => {
    router.path(path)
    configure(router)
  })

  const spec = getRouteGroup(key)!.toRouteGroup<unknown>()

  const level = spec.levels?.[0]
  const group: RouteGroup = {
    path: spec.path,
    name,
    target: key,
    detail: level?.detail && fold<RouteGroupDetail>(level.detail),
  }

  return spec.routes.map((route): Route<unknown> => {
    // Mirrors buildRouting: anything declared at either level is protection unless the result is public.
    const authz = mergeAuthz(spec.authz, route.authz)
    // Also mirrors buildRouting: the effective schemes are folded while the route compiles, so a route
    // naming none carries the application's default rather than leaving the generator to find it.
    const named = authz?.schemes
    const schemes =
      named !== undefined && named.length > 0
        ? named
        : options.defaultScheme === undefined
          ? []
          : [options.defaultScheme]

    return {
      methods: [...new Set(route.method.map(method => method.toUpperCase()))],
      url: routeURL(options.prefix ?? spec.prefix, spec.path, route.path),
      group,
      accept: route.accept.length > 0 ? route.accept : spec.accept,
      contentType: route.contentType !== '' ? route.contentType : spec.contentType,
      parameters: route.parameters,
      name: route.name,
      schema: route.schema,
      statusCode: route.statusCode,
      // Empty, as on a compiled route that declares none.
      header: new Map(),
      // A route's key replaces its group's, as the levels are laid over each other while routes compile.
      options: fold<Partial<RouteOptions>>([...(level?.options ?? []), ...(route.options ?? [])]),
      detail: route.detail && fold<RouteDetail>(route.detail),
      authorization: {
        hasProtection: authz !== undefined && !authz.allowAnonymous,
        options: authz,
        schemes,
      },
    }
  })
}

/** One level's inputs laid over each other. A fixture writes plain objects, never a function. */
function fold<T>(inputs: ReadonlyArray<T | ((...args: never[]) => unknown)>): T {
  return Object.assign({}, ...inputs)
}

/** A route builder with the method, path and name already set. */
export function fixtureRoute(method: string, path: string, name: string): RouteBuilder {
  return new RouteBuilder().method(method).path(path).name(name)
}

export function fixtureOptions(overrides: Partial<OpenAPIOptions> = {}): OpenAPIOptions {
  return { ...defaultOpenAPIOptions(), ...overrides }
}
