import type { Duration } from '@caffeinejs/std/duration'

import type { Principal } from '../identity.js'

/** Raw tokens from an identity provider's token endpoint. */
export interface RemoteAuthenticationTokens {
  accessToken?: string
  refreshToken?: string
  tokenType?: string
  /** How long the access token lasts: the token response's `expires_in`, which counts seconds, as a `Duration`. */
  expiresIn?: Duration
  scope?: string
  /** Present only for OpenID Connect providers. */
  idToken?: string
}

/**
 * What the caller of a sign-in or a challenge knows and the handler cannot work out for itself: where to send the
 * user afterwards, whether the session should outlive the browser.
 */
export interface AuthenticationProperties {
  /**
   * Where to send the user once the operation completes.
   *
   * Cookie sign-in uses it as the `returnUrl` on the login redirect; the OAuth-family strategies use it as
   * the post-callback destination instead of the URL the challenge happened to interrupt. Always
   * revalidated against the same-origin rule before use — a caller-supplied redirect target is exactly the
   * shape of an open redirect.
   *
   * It is the URL the browser will request, so it carries the application's base path. Written `~/dashboard`, it
   * is resolved against the base path the way `ctx.redirect` resolves it.
   */
  redirectURI?: string
  /**
   * Whether the session should survive the browser closing. The cookie scheme writes a `Max-Age` when set, or
   * issues a durable remember-me credential when it has a store for one.
   */
  isPersistent?: boolean
  /**
   * The identity provider's tokens, on a session an OAuth strategy signed in with `saveTokens` on. A cookie scheme
   * keeps them only in its session store, never in the cookie.
   */
  tokens?: RemoteAuthenticationTokens
  /**
   * The scheme whose sign-in wrote the session. A scheme that keeps sessions records it on `persist` — the ticket's
   * `scheme` when this is unset — and hands it back on the ticket it authenticates. An OAuth strategy accepts only the
   * sessions it issued.
   */
  issuingScheme?: string
  /**
   * The subject the issuing OAuth strategy knows the user by: the provider's identifier, also when `sub` is an
   * application user's id. A scheme that keeps sessions records it and hands it back.
   */
  loginSubject?: string
}

export class AuthenticationTicket {
  constructor(
    readonly principal: Principal,
    readonly scheme: string,
    readonly properties?: AuthenticationProperties,
  ) {}
}

export class AuthenticateResult {
  private constructor(
    readonly ticket?: AuthenticationTicket,
    readonly error?: Error,
  ) {}

  get succeeded(): boolean {
    return this.ticket !== undefined
  }

  static none(): AuthenticateResult {
    return new AuthenticateResult()
  }

  static success(ticket: AuthenticationTicket): AuthenticateResult {
    return new AuthenticateResult(ticket)
  }

  static fail(error: Error): AuthenticateResult {
    return new AuthenticateResult(undefined, error)
  }
}
