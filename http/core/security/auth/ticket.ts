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

/** What a sign-in or a challenge carries beside the principal. */
export interface AuthenticationProperties {
  /**
   * Where to send the user once the operation completes, as the browser will request it: with the base path, or written
   * `~/dashboard`. A target that would leave this origin is dropped.
   */
  redirectURI?: string
  /** Whether the session should survive the browser closing. */
  isPersistent?: boolean
  /**
   * The identity provider's tokens, on a session an OAuth strategy signed in with `saveTokens` on. A cookie scheme
   * keeps them only in its session store, never in the cookie.
   */
  tokens?: RemoteAuthenticationTokens
  /**
   * The scheme whose sign-in wrote the session. A scheme that keeps sessions records it on `persist`, the ticket's
   * `scheme` when this is unset, and returns it on the ticket it authenticates.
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
