import {
  accessControlExempt,
  SAFE_METHODS,
  type AuthenticationSchemeProvider,
  type AuthorizationOptions,
  type RegisteredRoute,
  type RouteRegistry,
} from '@caffeinejs/http'

import type { ToolInfo } from '../tool.js'
import type { SecurityRecord, ServerRoutesRecord } from './routes.schema.js'

export const routesTool: ToolInfo = {
  id: 'routes',
  title: 'Routes',
  description: 'Every route of every server, and what each one requires',
}

type RouteRecord = ServerRoutesRecord['routes'][number]

/** What `accessControlExempt()` marks a route with. */
const EXEMPT = accessControlExempt().accessControlExempt

/** Reads every server's routes and what protects them, as the application registered them. */
export class RoutesTool {
  readonly #registry: RouteRegistry
  readonly #schemes: AuthenticationSchemeProvider | undefined
  readonly #authz: AuthorizationOptions | undefined

  constructor(
    registry: RouteRegistry,
    schemes: AuthenticationSchemeProvider | undefined,
    authz: AuthorizationOptions | undefined,
  ) {
    this.#registry = registry
    this.#schemes = schemes
    this.#authz = authz
  }

  /** Every server's routes, or only those of the server `only` names: `''` for the application's own. */
  servers(only: string | undefined): ServerRoutesRecord[] {
    return this.#registry.servers
      .filter(({ server }) => only === undefined || (server ?? '') === only)
      .map(({ server, basePath, routes }) => ({ server: server ?? '', basePath, routes: routes.map(recordOf) }))
  }

  security(): SecurityRecord {
    return {
      authentication: {
        schemes: [...(this.#schemes?.schemeNames ?? [])],
        defaultScheme: this.#schemes?.defaultAuthenticateScheme || undefined,
      },
      authorization: {
        fallbackPolicy: this.#authz?.fallbackPolicy?.name,
        defaultPolicy: this.#authz?.authorizeDecoratorDefaultPolicy.name,
      },
    }
  }
}

function recordOf({ methods, url, route, group, options }: RegisteredRoute): RouteRecord {
  const { authorization, schema } = route
  const declared = authorization.options
  const skipped = route.options.accessControlExempt === EXEMPT
  const allowAnonymous = declared?.allowAnonymous === true

  return {
    methods: [...methods],
    url,
    handler: String(route.name),
    group: group.name,
    produces: route.contentType || undefined,
    consumes: [...route.accept],
    status: typeof route.statusCode === 'number' && route.statusCode > 0 ? route.statusCode : undefined,
    timeout: route.timeout,
    bodyLimit: route.bodyLimit,
    schema: {
      params: schema?.params !== undefined,
      querystring: schema?.querystring !== undefined,
      headers: schema?.headers !== undefined,
      body: schema?.body !== undefined,
      response: schema?.response !== undefined,
    },
    security: {
      authentication: { skipped, schemes: [...(declared?.schemes ?? [])], allowAnonymous },
      authorization: {
        protected: !skipped && !allowAnonymous && authorization.authorizer != null,
        // A route that declared nothing had the fallback policy compiled in.
        fallback: declared === undefined && authorization.authorizer != null,
        policies: [...(declared?.policies ?? [])],
        roleGroups: (declared?.roleGroups ?? []).map(roles => [...roles]),
        defaultPolicy: declared?.defaultPolicy === true,
      },
      guards: (route.guards ?? []).map(guard => guard.name),
      csrf: csrfOf(methods, options),
    },
  }
}

function csrfOf(methods: readonly string[], options: RegisteredRoute['options']): RouteRecord['security']['csrf'] {
  if (options.csrf?.exempt === true) {
    return 'exempt'
  }

  return methods.every(method => SAFE_METHODS.has(method)) ? 'safe' : undefined
}
