import type { CookieSecret } from '../../../../cookie/signer.js'
import { sealJWT, sealingKey, unsealJWT } from '../sealed_jwt.js'

/**
 * What a cookie of the OAuth-family strategies is for, carried as the token's `typ` and folded into its key: the
 * state of a sign-in under way, the only cookie a strategy writes.
 *
 * The purpose keeps a state token apart from every other sealed token, even one sealed under the same secret: the
 * wrong purpose fails at the key before the claim check runs. The strategy name keeps two handlers sharing one
 * `sessionSecret` from reading each other's state. The builder refuses two schemes under one name, which is what keeps
 * this namespace unique across protocols without the protocol appearing in it.
 */
export type OIDCTokenPurpose = 'oidc-state+jwt'

const info = (purpose: OIDCTokenPurpose, scheme: string) => `caffeine:oidc:${purpose}:${scheme}`

export function keyFor(secret: string, purpose: OIDCTokenPurpose, scheme: string): Promise<CryptoKey> {
  return sealingKey(secret, info(purpose, scheme))
}

export function sealCookie(
  payload: Record<string, unknown>,
  purpose: OIDCTokenPurpose,
  secret: CookieSecret,
  scheme: string,
  exp: number,
): Promise<string> {
  return sealJWT(payload, purpose, secret, info(purpose, scheme), exp)
}

export function unsealCookie<T>(
  cookie: string,
  purpose: OIDCTokenPurpose,
  secret: CookieSecret,
  scheme: string,
): Promise<T> {
  return unsealJWT<T>(cookie, purpose, secret, info(purpose, scheme))
}
