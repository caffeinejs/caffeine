import type { Duration } from '@caffeinejs/std/duration'

import type { RemoteAuthenticationTokens } from '../ticket.js'

/** One identity of a signed-in principal, as a cookie scheme keeps it. */
export interface CookieSessionIdentity {
  authenticationType: string
  authenticated: boolean
  /** The claim type the restored identity reads roles from. */
  roleClaimType: string
  claims: Array<{ type: string; value: unknown; issuer: string }>
  /** The `securityStamp` of the user record the identity was built from, when it was built from one. */
  securityStamp?: string
}

/** The principal a cookie scheme restores, sealed in the cookie or kept in a session store. */
export interface CookieSession {
  /** Whether the principal was authenticated, apart from each of its identities. */
  authenticated: boolean
  identities: CookieSessionIdentity[]
  /** Whether the cookie carries `Max-Age`. */
  persistent?: boolean
  /** The scheme whose sign-in wrote the session. */
  issuingScheme: string
  /** The subject the issuing OAuth strategy knows the user by. */
  loginSubject?: string
}

/** A session held server-side, addressed by an opaque key carried in the cookie. */
export interface StoredCookieSession {
  session: CookieSession
  /** The principal's `sub` claim. The index for revoking every session belonging to one user. */
  subject: string

  /**
   * The identity provider's tokens, when the strategy that signed the user in saves them. Keep them on the server: a
   * refresh token is a long-lived credential.
   */
  tokens?: RemoteAuthenticationTokens
}

/**
 * Holds a cookie scheme's sessions server-side, so that they can be revoked before they expire. Back it with storage
 * every instance shares, such as Redis or a database: with one store per instance, a revoked session lives on
 * elsewhere.
 */
export interface CookieSessionStore {
  /** Keeps a session under `key` for `ttl`. The key is a bearer credential: never derive or replace it. */
  store(key: string, session: StoredCookieSession, ttl: Duration): Promise<void>

  /** Returns undefined for an unknown, expired, or revoked key. */
  retrieve(key: string): Promise<StoredCookieSession | undefined>

  remove(key: string): Promise<void>

  /**
   * Revokes every session of one user, matched on `subject`. With `issuingScheme`, revokes only the sessions that
   * scheme signed in, matched on their `loginSubject`, or on `subject` when they have none.
   */
  removeBySubject(subject: string, issuingScheme?: string): Promise<void>
}

/**
 * Checks the shape of a session read back from a store or a cookie.
 *
 * @throws TypeError when the session is malformed.
 */
export function assertValidSession(value: unknown): asserts value is CookieSession {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('session is not an object')
  }

  const session = value as Partial<Record<keyof CookieSession, unknown>>
  if (!isNonEmptyString(session.issuingScheme)) {
    throw new TypeError('session has no issuingScheme')
  }

  if (session.loginSubject !== undefined && !isNonEmptyString(session.loginSubject)) {
    throw new TypeError('session has a loginSubject that is not a string')
  }

  if (typeof session.authenticated !== 'boolean') {
    throw new TypeError('session does not say whether its principal was authenticated')
  }

  if (!Array.isArray(session.identities) || session.identities.length === 0) {
    throw new TypeError('session has no identities')
  }

  for (const identity of session.identities as unknown[]) {
    const fields = (identity ?? {}) as Partial<Record<keyof CookieSessionIdentity, unknown>>
    if (!isNonEmptyString(fields.authenticationType) || !isNonEmptyString(fields.roleClaimType)) {
      throw new TypeError('session has an identity with no authenticationType or roleClaimType')
    }
    if (typeof fields.authenticated !== 'boolean') {
      throw new TypeError('session has an identity that does not say whether it was authenticated')
    }
    if (!Array.isArray(fields.claims)) {
      throw new TypeError('session has an identity whose claims are not an array')
    }
    if (fields.securityStamp !== undefined && !isNonEmptyString(fields.securityStamp)) {
      throw new TypeError('session has an identity whose securityStamp is not a string')
    }
    for (const claim of fields.claims as unknown[]) {
      if (claim === null || typeof claim !== 'object' || !('value' in claim)) {
        throw new TypeError('session has a claim with no value')
      }
      const { type, issuer } = claim as { type?: unknown; issuer?: unknown }
      if (!isNonEmptyString(type) || typeof issuer !== 'string') {
        throw new TypeError('session has a claim with no type or issuer')
      }
    }
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}
