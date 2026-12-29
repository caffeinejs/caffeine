import type { Provider } from '@caffeinejs/di'

import type { IContext } from '../../../context.js'
import { callInside, inside } from '../../lifecycle/lifecycle.js'
import type { PrincipalMapper } from '../identity.js'
import { AuthenticationState, type SchemeAuthentication } from './authentication_state.js'
import { ErrAuthSchemeNotFound } from './errors.js'
import { ForwardAuthenticationHandler } from './forward/forward.js'
import type { AuthenticationHandler } from './handler.js'
import { RemoteAuthenticationHandler } from './internal/remote/remote.js'
import type { AuthenticationSchemeProvider } from './scheme_provider.js'
import { AuthenticateResult, type AuthenticationProperties, AuthenticationTicket } from './ticket.js'

export class AuthenticationService {
  readonly #schemeProvider: AuthenticationSchemeProvider
  readonly #mapper: Provider<PrincipalMapper> | undefined

  constructor(schemeProvider: AuthenticationSchemeProvider, mapper?: Provider<PrincipalMapper>) {
    this.#schemeProvider = schemeProvider
    this.#mapper = mapper
  }

  /**
   * Authenticates the request with `scheme`, once.
   *
   * A request authenticates more than once by design: the router-level hook runs the default scheme, a
   * route naming its own schemes re-authenticates with those, and a controller holding this service can
   * ask again. Without a memo each of those is a fresh verification — a fresh JWKS lookup, a fresh store
   * round-trip — and, worse, a fresh run of whatever side effects a handler performs while reading a
   * credential. The cookie scheme's durable remember-me rotates a single-use token inside
   * `authenticate()`, so the second call of a request would present the token the first call had just
   * invalidated and the guard would read its own rotation as theft.
   *
   * This service is a singleton, so what a scheme did is recorded on the request — `ctx.auth` — and lives
   * exactly as long as it. The *promise* is kept, not the result, so concurrent callers within one request
   * coalesce onto a single in-flight verification instead of racing. A rejection is kept with the same
   * reasoning: a failing scheme must fail identically for every caller in the request.
   */
  authenticate(ctx: IContext, scheme: string): Promise<AuthenticateResult> {
    const entry = (ctx.auth ??= new AuthenticationState()).for(scheme)
    return (entry.pending ??= this.#authenticate(ctx, scheme, entry))
  }

  async #authenticate(ctx: IContext, scheme: string, entry: SchemeAuthentication): Promise<AuthenticateResult> {
    // An unregistered name used to come back as `none()` — indistinguishable from "the caller presented no
    // credential". A typo in a route's `schemes` therefore produced a blanket 401 with nothing to point at,
    // and on a route whose policy does not demand an identity it admitted the caller anonymously instead.
    const handler = inside(ctx, () => this.#handlerFor(scheme).get())
    const result = await callInside(ctx, () => handler.authenticate(ctx))

    // What a forwarding scheme or an OAuth strategy hands back is what another scheme decided, which came through here
    // already.
    const delegated = handler instanceof ForwardAuthenticationHandler || handler instanceof RemoteAuthenticationHandler
    const mapped =
      result.succeeded && this.#mapper !== undefined && !delegated
        ? AuthenticateResult.success(
            new AuthenticationTicket(
              await callInside(ctx, () => this.#mapper!.get()(ctx, result.ticket!.principal)),
              scheme,
              result.ticket?.properties,
            ),
          )
        : result

    entry.result = mapped

    return mapped
  }

  /**
   * Challenges with `schemeName`, handing the scheme back whatever it already decided for this request.
   *
   * A scheme that rejected a credential can then say why — the reason travels in the `AuthenticateResult` it
   * returned, not in state the scheme keeps for itself. Nothing is authenticated here: a scheme that has not
   * run is challenged with nothing to fault.
   */
  challenge(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultChallengeScheme
    return callInside(ctx, () => this.#handlerFor(name).get().challenge(ctx, properties, this.resultFor(ctx, name)))
  }

  forbid(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultForbidScheme
    return callInside(ctx, () => this.#handlerFor(name).get().forbid(ctx, properties))
  }

  // `schemeName` is optional so the documented fallback to the default authenticate scheme is reachable:
  // it was declared required while the body already coalesced it, making the `??` dead and the default
  // unusable without passing `undefined` past a type that forbade it. `challenge`/`forbid` had it right.
  persist(ctx: IContext, schemeName: string | undefined, ticket: AuthenticationTicket): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultAuthenticateScheme
    return callInside(ctx, () => this.#handlerFor(name).get().persist(ctx, ticket))
  }

  /** Ends the session the scheme keeps here, and nothing else. The request is left for the caller to answer. */
  revoke(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultAuthenticateScheme
    return callInside(ctx, () => this.#handlerFor(name).get().revoke(ctx, properties))
  }

  /**
   * Signs the user out everywhere the scheme reaches: here, and at the identity provider when there is one.
   *
   * An OpenID Connect scheme answers the request by sending the browser to the provider's end-session endpoint, so
   * this is the last thing a handler does. With {@link revoke} alone the provider still knows the user, and the
   * next sign-in goes through without a prompt. A scheme with nowhere else to sign out of only revokes, and the
   * request is still the caller's to answer.
   */
  signOut(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultAuthenticateScheme
    return callInside(ctx, () => this.#handlerFor(name).get().signOut(ctx, properties))
  }

  /**
   * The result a scheme already produced for this request, if it has run.
   *
   * Readable without awaiting, and never starts an authentication of its own — so a caller deciding how
   * to respond to a failure can consult what already happened rather than re-running it.
   */
  resultFor(ctx: IContext, scheme: string): AuthenticateResult | undefined {
    return ctx.auth?.find(scheme)?.result
  }

  /** Resolves a scheme name to its handler, or throws naming what *is* registered. */
  #handlerFor(name: string): Provider<AuthenticationHandler> {
    const scheme = this.#schemeProvider.schemeFor(name)
    if (!scheme) {
      throw new ErrAuthSchemeNotFound(name, this.#schemeProvider.schemeNames)
    }

    return scheme
  }
}
