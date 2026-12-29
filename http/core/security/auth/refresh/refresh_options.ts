import type { Duration } from '@caffeinejs/std/duration'
import type { JWTPayload } from 'jose'

import type { Principal } from '../../identity.js'
import type { SeriesTokenRecord } from '../internal/series_token.js'

/**
 * Reloads the principal of a refresh token; return `null` to revoke the token. A principal first built with
 * `buildCredentialPrincipal` has to be built with it again, from the user's current record.
 */
export type RefreshPrincipalResolver = (
  subject: string,
  record: SeriesTokenRecord,
) => Promise<Principal | null> | Principal | null

export interface RefreshTokenOptions {
  resolve: RefreshPrincipalResolver
  /** Access-token lifetime, at least one second. Defaults to 15 minutes. */
  accessTTL?: Duration
  /**
   * How long a refresh token stays valid, at least one second; defaults to 30 days. Each refresh starts it again:
   * {@link absoluteTTL} limits the whole.
   */
  refreshTTL?: Duration
  /** How long a client can keep refreshing from its sign-in, at least one second. No limit by default. */
  absoluteTTL?: Duration
  /** Maps the principal to the access-token payload. Defaults to every claim as `type: value`. */
  claims?: (principal: Principal) => JWTPayload
}

export class RefreshTokenOptionsBuilder {
  readonly #options: Partial<RefreshTokenOptions> = {}

  resolve(resolver: RefreshPrincipalResolver): this {
    this.#options.resolve = resolver
    return this
  }

  accessTTL(ttl: Duration): this {
    this.#options.accessTTL = ttl
    return this
  }

  refreshTTL(ttl: Duration): this {
    this.#options.refreshTTL = ttl
    return this
  }

  /** Limits how long a client can keep refreshing without signing in again. */
  absoluteTTL(ttl: Duration): this {
    this.#options.absoluteTTL = ttl
    return this
  }

  claims(claims: (principal: Principal) => JWTPayload): this {
    this.#options.claims = claims
    return this
  }

  build(): RefreshTokenOptions {
    if (this.#options.resolve == null) {
      throw new Error('Cannot configure refresh tokens: a "resolve" principal resolver is required')
    }

    return this.#options as RefreshTokenOptions
  }
}
