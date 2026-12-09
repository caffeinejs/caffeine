import { Day, type Duration, Minute, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import type { JWTPayload } from 'jose'

import { ErrHTTPUnauthorized } from '../../../error/http.js'
import { Identity, Principal } from '../../identity.js'
import { securityStampOf } from '../credentials/security_stamp.js'
import { ErrAuthConfiguration } from '../errors.js'
import { lifetimeViolation } from '../internal/lifetime.js'
import {
  newSeriesToken,
  parseToken,
  readSeriesToken,
  rotateSeriesToken,
  type SeriesTokenPolicy,
} from '../internal/series_token.js'
import { JWTService } from '../jwt/jwt_service.js'
import type { RefreshPrincipalResolver, RefreshTokenOptions } from './refresh_options.js'
import type { RefreshTokenStore } from './refresh_token_store.js'

/** Thrown when a presented refresh token is missing, unknown, expired, rotated-away, or revoked. */
export class ErrRefreshTokenRejected extends ErrHTTPUnauthorized {
  constructor(message: string = 'Refresh token rejected') {
    super(message, { code: 'ERR_REFRESH_TOKEN_REJECTED' })
    this.name = 'ErrRefreshTokenRejected'
  }
}

export interface RefreshTokenPair {
  /** Signed access JWT. */
  accessToken: string
  /** Opaque `series:token` refresh credential. Rotated on every {@link RefreshTokenService.refresh}. */
  refreshToken: string
  /** Access-token lifetime, echoed for the client. OAuth's `expires_in` is `Math.floor(expiresIn / Second)`. */
  expiresIn: Duration
}

const DEFAULT_ACCESS_TTL = 15 * Minute
const DEFAULT_REFRESH_TTL = 30 * Day

/**
 * Bearer refresh-token grant: issues an access JWT paired with a durable, server-side, rotating
 * refresh token, and exchanges a refresh token for a fresh pair. Transport-agnostic — the caller
 * decides how the tokens travel (JSON body, header). Shares the series+token model with the cookie scheme's
 * remember-me: rotate on use, and take a token spent twice for what it is.
 */
export class RefreshTokenService {
  readonly #jwt: JWTService
  readonly #store: RefreshTokenStore
  readonly #resolve: RefreshPrincipalResolver
  readonly #accessTTL: Duration
  readonly #policy: SeriesTokenPolicy
  readonly #claims: (principal: Principal) => JWTPayload

  /** @throws {@link ErrAuthConfiguration} when a lifetime is under one second. */
  constructor(jwt: JWTService, store: RefreshTokenStore, options: RefreshTokenOptions) {
    for (const option of ['accessTTL', 'refreshTTL', 'absoluteTTL'] as const) {
      const violation = lifetimeViolation(option, options[option])
      if (violation !== undefined) {
        throw new ErrAuthConfiguration(
          errMessage(`Cannot create RefreshTokenService: ${violation}`)
            .solutions('Write it with the constants, such as 15 * Minute or 30 * Day')
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }
    }

    this.#jwt = jwt
    this.#store = store
    this.#resolve = options.resolve
    this.#accessTTL = options.accessTTL ?? DEFAULT_ACCESS_TTL
    this.#claims = options.claims ?? defaultClaims
    this.#policy = {
      // A series records epoch seconds.
      idleSeconds: Math.floor((options.refreshTTL ?? DEFAULT_REFRESH_TTL) / Second),
      absoluteSeconds: options.absoluteTTL != null ? Math.floor(options.absoluteTTL / Second) : undefined,
      // Strict single use (RFC 9700 §4.14.2). A request that lost the race has no new refresh token to be handed,
      // so there is nothing a grace window could give it.
      graceSeconds: 0,
    }
  }

  /** Mint a fresh access + refresh pair for an authenticated principal (login / guest issuance). */
  async issue(principal: Principal): Promise<RefreshTokenPair> {
    const subject = subjectOf(principal)
    const accessToken = await this.#jwt.sign(this.#payload(principal), { subject, expiresIn: this.#accessTTL })

    const { record, token } = newSeriesToken(subject, this.#policy)
    const stamp = securityStampOf(principal)
    await this.#store.create(stamp === undefined ? record : { ...record, securityStamp: stamp })

    return { accessToken, refreshToken: token, expiresIn: this.#accessTTL }
  }

  /**
   * Exchanges a refresh token for a new pair: reloads the principal through the resolver, signs the access JWT,
   * and only then spends the refresh token.
   *
   * A refresh token is good once. Presented a second time — by a thief, or by the client it was stolen from —
   * it revokes the whole family, the pair handed out in between included, so both have to sign in again.
   *
   * @throws ErrRefreshTokenRejected for a malformed, unknown, expired or replayed token, when the resolver no
   * longer knows the subject, and when the resolved principal does not carry the stamp the token was issued with.
   * The message never says which.
   */
  async refresh(refreshToken: string): Promise<RefreshTokenPair> {
    const reading = await readSeriesToken(this.#store, refreshToken, this.#policy)
    if (reading.status !== 'current') {
      throw new ErrRefreshTokenRejected()
    }

    const { record } = reading

    const principal = await this.#resolve(record.subject, record)
    if (!principal) {
      await this.#store.remove(record.series)
      throw new ErrRefreshTokenRejected()
    }

    // A token issued for a user's record refreshes only to that user's current record, and one issued for any other
    // principal only to a principal without a stamp: never to whichever local user happens to share its subject.
    const stamp = securityStampOf(principal)
    if (
      stamp !== record.securityStamp ||
      (stamp !== undefined && principal.findFirst('sub')?.value !== record.subject)
    ) {
      await this.#store.remove(record.series)
      throw new ErrRefreshTokenRejected()
    }

    // Signed before the token is spent: a failure here must not leave the client holding a token that was rotated
    // away and nothing to replace it with.
    const accessToken = await this.#jwt.sign(this.#payload(principal), {
      subject: record.subject,
      expiresIn: this.#accessTTL,
    })

    const rotated = await rotateSeriesToken(this.#store, refreshToken, record, this.#policy)
    if (rotated.status !== 'rotated') {
      throw new ErrRefreshTokenRejected()
    }

    return { accessToken, refreshToken: rotated.token, expiresIn: this.#accessTTL }
  }

  /** The access-token payload, mapped from the principal without its stamp: the stamp stays on the server. */
  #payload(principal: Principal): JWTPayload {
    const unstamped = principal.identities.map(
      i => new Identity(i.authenticationType, i.authenticated, [...i.claims], i.roleClaimType),
    )
    return this.#claims(new Principal(principal.authenticated, unstamped))
  }

  /** Revoke a single refresh credential (sign-out of one device). */
  async revoke(refreshToken: string): Promise<void> {
    const parsed = parseToken(refreshToken)
    if (parsed) {
      await this.#store.remove(parsed.series)
    }
  }

  /** Revoke every refresh credential a user holds ("log out everywhere"). */
  async revokeAllForSubject(subject: string): Promise<void> {
    await this.#store.removeBySubject(subject)
  }
}

function subjectOf(principal: Principal): string {
  const sub = principal.findFirst('sub')?.value
  if (typeof sub !== 'string' || sub.length === 0) {
    throw new Error('Cannot issue a refresh token: principal has no "sub" claim')
  }

  return sub
}

/** Every claim as `type: value`, a type that appears more than once becoming the list of its values. */
function defaultClaims(principal: Principal): JWTPayload {
  // Nothing inherited: a claim typed `constructor` has not appeared before just because every object has one, and
  // one typed `__proto__` is a key like any other.
  const payload = Object.create(null) as JWTPayload

  for (const claim of principal.claims()) {
    if (!(claim.type in payload)) {
      payload[claim.type] = claim.value
      continue
    }

    const current = payload[claim.type]
    payload[claim.type] = Array.isArray(current) ? [...(current as unknown[]), claim.value] : [current, claim.value]
  }

  return payload
}
