import type { Container } from '@caffeinejs/di'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer, HTTPSetupContext } from '../../plugin.js'
import { kCookieSettings } from '../cookie/keys.js'
import type { IRouteGroup, Route } from '../routing/route.js'
import { ErrAuthenticationCookies, ErrAuthenticationRequired, ErrAuthSchemeNotFound } from './auth/errors.js'
import { OIDCRoutesRef } from './auth/oidc/oidc_routes_ref.js'
import { mountOIDCRoutes } from './auth/oidc/routes.js'
import { AuthenticationSchemeProvider } from './auth/scheme_provider.js'
import { AuthenticationService } from './auth/service.js'
import type { AuthzRouteService } from './authz/route_service.js'
import { authenticateAndAuthorize, gateOf, ownRoute, resolveGate, type GatedRoute, type ResolvedGate } from './gate.js'

/**
 * Refuses an application that protects a route without authentication installed.
 *
 * @throws ErrAuthenticationRequired when a route declares protection and nothing can authenticate a caller.
 */
export function assertAuthenticationConfigured(container: Container, routeGroups: readonly IRouteGroup<any>[]): void {
  if (container.getOptional(AuthenticationService) !== undefined) {
    return
  }

  if (routeGroups.some(group => group.routes.some(route => route.authorization.hasProtection))) {
    throw new ErrAuthenticationRequired()
  }
}

/**
 * Refuses a route naming an authentication scheme that is not registered.
 *
 * @throws ErrAuthSchemeNotFound when a compiled route names a scheme no `addX(...)` registered.
 */
export function assertRouteSchemesResolve(container: Container, routeGroups: readonly IRouteGroup<any>[]): void {
  const schemeProvider = container.getOptional(AuthenticationSchemeProvider)
  if (schemeProvider === undefined) {
    return
  }

  for (const group of routeGroups) {
    for (const route of group.routes) {
      for (const scheme of route.authorization.options?.schemes ?? []) {
        if (schemeProvider.schemeFor(scheme) === undefined) {
          throw new ErrAuthSchemeNotFound(scheme, schemeProvider.schemeNames)
        }
      }
    }
  }
}

export const kGateOptions = Symbol('caffeine.http.auth.gateOptions')

export class AuthenticationGateBuilder {
  #label = 'default'
  #defaultScheme: string | undefined
  #oidcRoutes = true

  /**
   * Labels this gate, `default` unless set. A gate inside a route group that another gate covers needs a label of its
   * own.
   */
  name(label: string): this {
    this.#label = label
    return this
  }

  /**
   * The scheme that authenticates and challenges a route this gate covers when the route names none, in place of the
   * application's defaults.
   *
   * @throws ErrAuthSchemeNotFound at start-up when no scheme is registered under `name`.
   */
  defaultScheme(name: string): this {
    this.#defaultScheme = name
    return this
  }

  /**
   * Whether this gate may register the sign-in and callback routes of the OAuth strategies. On by default: turn it off
   * for a gate on a router or a controller whose path does not hold those routes.
   */
  oidcRoutes(enabled: boolean): this {
    this.#oidcRoutes = enabled
    return this
  }

  [kGateOptions](): { label: string; defaultScheme: string | undefined; oidcRoutes: boolean } {
    return { label: this.#label, defaultScheme: this.#defaultScheme, oidcRoutes: this.#oidcRoutes }
  }
}

/**
 * The authentication gate: authenticates each request, and authorizes it when the route is protected. It requires
 * `Authentication(...)` to be installed, and start-up refuses a protected route no gate covers.
 *
 * @throws ErrFeatureNotInstalled at start-up when `Authentication(...)` is not installed.
 * @throws ErrAuthSchemeNotFound at start-up when the gate's `defaultScheme(...)` names an unregistered scheme.
 * @throws ErrAuthenticationCookies at start-up when a scheme keeps its session in a cookie and cookies are off.
 * @throws ErrConfiguration at start-up when two gates under one label would cover one route.
 * @throws ErrAuthConfiguration at start-up when the gate that registers the OIDC routes is on a router or a controller
 *   whose path a callback or sign-in path is outside.
 */
export function authentication<C = unknown>(
  configure?: HTTPPluginConfigurer<AuthenticationGateBuilder, C>,
): HTTPPlugin<C> {
  return context => {
    const builder = new AuthenticationGateBuilder()
    configure?.(builder, context)

    return authenticationGate(resolveGate(context, builder[kGateOptions]()))(context)
  }
}

function authenticationGate(resolved: ResolvedGate): HTTPPlugin {
  return context => {
    const { label, override, defaultScheme, oidcRoutes, service, cookieScheme } = resolved

    // Refused as the server starts, rather than as every request carrying the cookie failing to read it.
    if (cookieScheme !== undefined && !context.container.get(kCookieSettings).enabled) {
      throw new ErrAuthenticationCookies(cookieScheme)
    }

    if (oidcRoutes) {
      claimOIDCRoutes(context)
    }

    const id = Symbol(label)
    // Captured as each route registers: what a later hook writes on the route changes nothing this gate enforces.
    const authorizers = new WeakMap<Route, AuthzRouteService>()
    context.server.onRoute(route => {
      ownRoute(route, id, label)
      const authorizer = route.authorization.authorizer
      if (authorizer != null) {
        authorizers.set(route, authorizer)
      }
    })
    context.server.onRequest(function authentication(ctx) {
      const route = ctx.route
      // This gate's `onRoute` saw every route its `onRequest` covers: the entry names the innermost gate. A miss has
      // none, and is authenticated by the default scheme and authorized by nothing.
      const entry = route === undefined ? undefined : gateOf(route)
      if (entry !== undefined && entry.id !== id) {
        return
      }

      const authorizer = route === undefined || entry === undefined ? undefined : authorizers.get(route)
      return gate(ctx, service, defaultScheme, entry?.gated, authorizer, override)
    })
  }
}

/** Authenticates and authorizes, and sends what challenge() or forbid() set when the request may not go on. */
async function gate(
  ctx: IContext,
  service: AuthenticationService,
  defaultScheme: string,
  route: GatedRoute | undefined,
  authorizer: AuthzRouteService | undefined,
  override: string | undefined,
): Promise<void> {
  // challenge() and forbid() set the status and headers, or a redirect: an empty body sends them.
  if (!(await authenticateAndAuthorize(ctx, service, defaultScheme, route, authorizer, override)) && !ctx.sent) {
    ctx.body()
  }
}

/** Serves the OIDC routes from the first gate that keeps them on, in that gate's scope, at their own paths. */
function claimOIDCRoutes(context: HTTPSetupContext): void {
  const oidc = context.container.getOptional(OIDCRoutesRef)
  if (oidc === undefined || oidc.claimed) {
    return
  }

  oidc.claimed = true
  mountOIDCRoutes(context, oidc.meta)
}
