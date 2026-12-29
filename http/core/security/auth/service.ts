import type { Provider } from '@caffeinejs/di'

import type { IContext } from '../../../context.js'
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
   * Authenticates the request with `scheme`. A scheme runs once for each request, and later calls get the same result.
   */
  authenticate(ctx: IContext, scheme: string): Promise<AuthenticateResult> {
    const entry = (ctx.auth ??= new AuthenticationState()).for(scheme)
    return (entry.pending ??= this.#authenticate(ctx, scheme, entry))
  }

  async #authenticate(ctx: IContext, scheme: string, entry: SchemeAuthentication): Promise<AuthenticateResult> {
    // An unregistered name used to come back as `none()` — indistinguishable from "the caller presented no
    // credential". A typo in a route's `schemes` therefore produced a blanket 401 with nothing to point at,
    // and on a route whose policy does not demand an identity it admitted the caller anonymously instead.
    const handler = this.#handlerFor(scheme).get()
    const result = await handler.authenticate(ctx)

    // What a forwarding scheme or an OAuth strategy hands back is what another scheme decided, which came through here
    // already.
    const delegated = handler instanceof ForwardAuthenticationHandler || handler instanceof RemoteAuthenticationHandler
    const mapped =
      result.succeeded && this.#mapper !== undefined && !delegated
        ? AuthenticateResult.success(
            new AuthenticationTicket(
              await this.#mapper.get()(ctx, result.ticket!.principal),
              scheme,
              result.ticket?.properties,
            ),
          )
        : result

    entry.result = mapped

    return mapped
  }

  /** Challenges with `schemeName`, or with the default challenge scheme. Nothing is authenticated here. */
  challenge(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultChallengeScheme
    return this.#handlerFor(name).get().challenge(ctx, properties, this.resultFor(ctx, name))
  }

  forbid(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultForbidScheme
    return this.#handlerFor(name).get().forbid(ctx, properties)
  }

  // `schemeName` is optional so the documented fallback to the default authenticate scheme is reachable:
  // it was declared required while the body already coalesced it, making the `??` dead and the default
  // unusable without passing `undefined` past a type that forbade it. `challenge`/`forbid` had it right.
  persist(ctx: IContext, schemeName: string | undefined, ticket: AuthenticationTicket): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultAuthenticateScheme
    return this.#handlerFor(name).get().persist(ctx, ticket)
  }

  /** Ends the session the scheme keeps here, and nothing else. The request is left for the caller to answer. */
  revoke(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultAuthenticateScheme
    return this.#handlerFor(name).get().revoke(ctx, properties)
  }

  /**
   * Signs the user out everywhere the scheme reaches: here, and at the identity provider when there is one. It may
   * answer the request by sending the browser there, so call it last.
   */
  signOut(ctx: IContext, schemeName?: string, properties?: AuthenticationProperties): Promise<void> {
    const name = schemeName ?? this.#schemeProvider.defaultAuthenticateScheme
    return this.#handlerFor(name).get().signOut(ctx, properties)
  }

  /** The result a scheme already produced for this request, or `undefined` when there is none. */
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
