import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import type { Container } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../context.js'
import type { HTTPSetupContext } from '../../plugin.js'
import { ErrConfiguration } from '../error/common.js'
import type { RouteDefinition } from '../lifecycle/route_definition.js'
import type { Route } from '../routing/route.js'
import { ErrAuthenticationGateRequired, ErrAuthSchemeNotFound } from './auth/errors.js'
import { kAuthSchemeDescriptors } from './auth/keys.js'
import { AuthenticationSchemeProvider } from './auth/scheme_provider.js'
import { AuthenticationService } from './auth/service.js'
import type { AuthzRouteService } from './authz/route_service.js'
import { anonymousUser, mergePrincipals, type Principal } from './identity.js'

/** What the authentication gate has to know about the route a request matched. */
export interface GatedRoute {
  schemes?: readonly string[]
  allowAnonymous: boolean
}

/** One gate's settings, resolved as the gate registers. */
export interface ResolvedGate {
  readonly label: string
  /** The gate's `defaultScheme(...)`, when it set one. */
  readonly override: string | undefined
  /** What authenticates a route that names no scheme: the override, else the application's default. */
  readonly defaultScheme: string
  readonly oidcRoutes: boolean
  readonly service: AuthenticationService
  /** A scheme that keeps its session in a cookie, or `undefined` when none does. */
  readonly cookieScheme: string | undefined
}

/**
 * Resolves a gate's options against the container, as the gate registers.
 *
 * @throws ErrFeatureNotInstalled when `Authentication(...)` is not installed.
 * @throws ErrAuthSchemeNotFound when the gate's `defaultScheme(...)` names an unregistered scheme.
 */
export function resolveGate(
  context: HTTPSetupContext<any>,
  options: { label: string; defaultScheme: string | undefined; oidcRoutes: boolean },
): ResolvedGate {
  const { label, defaultScheme: override, oidcRoutes } = options

  // Plugins register at start-up: a gate registered without the feature is a boot failure naming the fix,
  // never a server that quietly authenticates nobody.
  if (!context.hasFeature('auth')) {
    throw new ErrFeatureNotInstalled(
      'auth',
      'Install authentication on the application: ".install(Authentication(a => a.addJWTBearer(...)))"',
    )
  }

  const container = context.container
  const service = container.get(AuthenticationService)
  const schemeProvider = container.get(AuthenticationSchemeProvider)

  if (override !== undefined && schemeProvider.schemeFor(override) === undefined) {
    throw new ErrAuthSchemeNotFound(override, schemeProvider.schemeNames)
  }

  return {
    label,
    override,
    defaultScheme: override ?? schemeProvider.defaultAuthenticateScheme,
    oidcRoutes,
    service,
    cookieScheme: cookieSchemeOf(container),
  }
}

/** A scheme that keeps its session in a cookie, or `undefined` when none does. */
function cookieSchemeOf(container: Container): string | undefined {
  // Bound by the `auth` feature, which `resolveGate` has already found installed.
  for (const [name, descriptor] of container.get(kAuthSchemeDescriptors)) {
    if (descriptor.in === 'cookie') {
      return name
    }
  }

  return undefined
}

/** What a gate reads off a route as its `onRoute` runs. */
function gatedRouteOf(route: Route): GatedRoute {
  const options = route.authorization.options

  return {
    schemes: options?.schemes,
    allowAnonymous: options?.allowAnonymous === true,
  }
}

/** Which gate authenticates a route on the engine, and what it reads off the route. */
export interface GateEntry {
  /** The innermost gate: the one that authenticates the route. */
  readonly id: symbol
  readonly gated: GatedRoute
  /** Every gate that covered the route, by label. */
  readonly labels: ReadonlyMap<string, symbol>
}

/** Where a route's gate entry lives: on its definition's options, one per route and server. */
const kGateEntry: unique symbol = Symbol('caffeine.http.gate')

declare module '../routing/options.js' {
  interface RouteOptions {
    /** Written by the gates covering the route in `onRoute`: the one that authenticates it, and every one by label. */
    [kGateEntry]?: GateEntry
  }
}

/**
 * Records gate `id` as the owner of `route`.
 *
 * @throws ErrConfiguration when another gate under the same label covered the route already.
 */
export function ownRoute(route: RouteDefinition, id: symbol, label: string): void {
  const previous = route.options[kGateEntry]
  const holder = previous?.labels.get(label)

  if (holder !== undefined && holder !== id) {
    throw new ErrConfiguration(
      errMessage(
        `Cannot register a second authentication gate labelled "${label}" over "${route.methods.join('|')} ` +
          `${route.url}": a gate under that label covers it already`,
      )
        .solutions(`Give the inner gate its own label: "authentication(g => g.name('admin'))"`)
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  const labels = new Map(previous?.labels)
  labels.set(label, id)
  // Hooks run outermost first, so the innermost gate runs last and wins.
  route.options[kGateEntry] = { id, labels, gated: gatedRouteOf(route) }
}

/** The gate that owns `route`, or `undefined` when no gate covers it. */
export function gateOf(route: Route): GateEntry | undefined {
  return route.options[kGateEntry]
}

/**
 * Refuses a protected route no gate owns, one the fallback policy protects included.
 *
 * @throws ErrAuthenticationGateRequired naming each one, one name per route: `GET|HEAD /x`.
 */
export function assertGated(
  routes: readonly {
    readonly definition: RouteDefinition
    readonly methods: readonly string[]
    readonly url: string
  }[],
): void {
  const ungated = routes
    .filter(({ definition }) => definition.authorization.authorizer != null && gateOf(definition) === undefined)
    .map(({ methods, url }) => `${methods.join('|')} ${url}`)

  if (ungated.length > 0) {
    throw new ErrAuthenticationGateRequired(ungated)
  }
}

/**
 * Establishes `ctx.user`, runs the route's authorization, and resolves to whether the request may go on.
 *
 * @param challengeScheme - The gate's `defaultScheme(...)`, which then challenges a route that names no scheme.
 */
export async function authenticateAndAuthorize(
  ctx: IContext,
  service: AuthenticationService,
  defaultScheme: string,
  route: GatedRoute | undefined,
  authorizer: AuthzRouteService | undefined,
  challengeScheme?: string,
): Promise<boolean> {
  const schemes = route?.schemes
  const named = schemes !== undefined && schemes.length > 0 && route?.allowAnonymous !== true

  ctx.user = named
    ? await authenticateNamed(ctx, service, schemes)
    : await authenticateDefault(ctx, service, defaultScheme)

  if (authorizer === undefined) {
    return true
  }

  const result = await authorizer.authorize(ctx, ctx.user)
  if (result.ok) {
    return true
  }

  // A route that names schemes must be challenged by those, not by the application default. Otherwise a
  // Basic-protected route in a browser-first application answers with the default scheme's redirect, which
  // an API client can neither follow nor satisfy. An unnamed route passes the gate's override, or `undefined`
  // for the application's own challenge chain.
  const challenged: Array<string | undefined> = schemes?.length ? [...schemes] : [challengeScheme]

  if (!ctx.user.authenticated) {
    // Every named scheme gets to contribute, each appending its own `WWW-Authenticate`, so a route accepting
    // Basic or Bearer advertises both. A scheme that answers the request itself — a redirect to a login page, a
    // body — has taken the response: one after it would turn the redirect back into a 401, or write to a reply
    // that already left.
    for (const scheme of challenged) {
      await service.challenge(ctx, scheme)

      if (ctx.sent || (ctx.statusCode >= 300 && ctx.statusCode < 400)) {
        break
      }
    }
  } else {
    // Forbid is a single decision, not an advertisement: the caller is authenticated and simply not
    // permitted, so repeating it per scheme would just overwrite one 403 with another.
    await service.forbid(ctx, challenged[0])
  }

  return false
}

async function authenticateDefault(
  ctx: IContext,
  service: AuthenticationService,
  defaultScheme: string,
): Promise<Principal> {
  const result = await service.authenticate(ctx, defaultScheme)
  return result.succeeded ? result.ticket!.principal : anonymousUser()
}

/**
 * Authenticates a route with every scheme it names, and never with the default scheme's principal, which would widen
 * access.
 */
async function authenticateNamed(
  ctx: IContext,
  service: AuthenticationService,
  schemes: readonly string[],
): Promise<Principal> {
  let user: Principal | undefined

  for (const scheme of schemes) {
    const result = await service.authenticate(ctx, scheme)
    if (result.succeeded) {
      user = mergePrincipals(user, result.ticket!.principal)
    }
  }

  return user ?? anonymousUser()
}
