import type { CookieSecret } from '../../../../cookie/signer.js'
import { sealJWT, sealingKey, unsealJWT } from '../sealed_jwt.js'

/**
 * What a sealed cookie of the OAuth-family strategies is for, carried as the token's `typ` and folded into its key, so
 * that no token of another purpose opens in its place.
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
