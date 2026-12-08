import type { Duration } from '@caffeinejs/std/duration'

import type { RemoteAuthenticationTokens } from '../ticket.js'

/** One identity of a signed-in principal, as a cookie scheme keeps it. */
export interface CookieSessionIdentity {
  authenticationType: string
  authenticated: boolean
  /** The claim type the restored identity reads roles from. */
  roleClaimType: string
  claims: Array<{ type: string; value: unknown; issuer: string }>
}

/**
 * A cookie scheme's session: the principal it restores, identity by identity as it was signed in, sealed in the
 * cookie or kept in a session store.
 */
export interface CookieSession {
  /** Whether the principal was authenticated, apart from each of its identities. */
  authenticated: boolean
  identities: CookieSessionIdentity[]
  /** Whether the cookie carries `Max-Age`. */
  persistent?: boolean
  /** The scheme whose sign-in wrote the session. */
  issuingScheme: string
}

/** A session held server-side, addressed by an opaque key carried in the cookie. */
export interface StoredCookieSession {
  session: CookieSession
  /** The principal's `sub` claim. The index for revoking every session belonging to one user. */
  subject: string

  /**
   * The identity provider's tokens, when the strategy that signed the user in saves them.
   *
   * Server-side only, and only ever here: a refresh token is the longest-lived credential in the system, and the
   * cookie is client-side and size-capped. A cookie scheme without a store refuses a ticket that carries them.
   */
  tokens?: RemoteAuthenticationTokens
}

/**
 * Holds a cookie scheme's sessions server-side, so they can be revoked before they expire.
 *
 * Without one the sealed cookie *is* the session: the server keeps no record of it, so signing out clears the cookie
 * from the responding browser and nothing more, and any copy of that cookie stays valid until it expires.
 *
 * No production implementation ships with this package. An in-process store is a footgun once there is more than one
 * instance: sessions break on the wrong node, and `removeBySubject` revokes only where it was called. Supply one
 * backed by whatever the deployment already shares, such as Redis or a database. `TestCookieSessionStore` in
 * `@caffeinejs/testing/http` covers tests.
 */
export interface CookieSessionStore {
  /**
   * Persists a session under a key the cookie scheme generated.
   *
   * Implementations must not derive or replace the key. It is a bearer credential and its entropy is the session's
   * security; the scheme mints it from `randomBytes(32)`.
   */
  store(key: string, session: StoredCookieSession, ttl: Duration): Promise<void>

  /** Returns undefined for an unknown, expired, or revoked key. */
  retrieve(key: string): Promise<StoredCookieSession | undefined>

  remove(key: string): Promise<void>

  /**
   * Revokes every session belonging to one user, for sign-out-everywhere and erasure requests. With `issuingScheme`,
   * only the sessions that scheme signed in: two identity providers may each have a user with the same subject.
   *
   * Implementations need a secondary index keyed by subject, not just a keyspace: a Redis store needs a SET per
   * subject alongside the session keys.
   */
  removeBySubject(subject: string, issuingScheme?: string): Promise<void>
}

/**
 * Asserts that a session read back — from a session store, or from a cookie sealed before its shape changed — is
 * well-formed.
 *
 * A store is supplied by the deployment and its serializer is outside this package's control: a round-trip that
 * drops a field, or returns a partially-deserialized row, must fail closed as an authentication failure rather than
 * throw on a later read of the claims.
 */
export function assertValidSession(value: unknown): asserts value is CookieSession {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('session is not an object')
  }

  const session = value as Partial<Record<keyof CookieSession, unknown>>
  if (!isNonEmptyString(session.issuingScheme)) {
    throw new TypeError('session has no issuingScheme')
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
