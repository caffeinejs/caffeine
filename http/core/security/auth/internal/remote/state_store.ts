import type { CookieSecret } from '../../../../cookie/signer.js'
import { nowSeconds } from '../series_token.js'
import { sealCookie, unsealCookie } from './_sealed_cookie.js'

export interface RemoteAuthenticationState {
  state: string
  nonce: string
  codeVerifier: string
  pkceMethod: 'S256' | 'plain'
  returnTo: string
  /** The strategy that issued this state, checked on the callback so that another one never completes it. */
  scheme: string
  issuer: string
}

/** The authorization round-trip must complete within this window. */
export const STATE_TTL_SECONDS = 600

export async function encodeState(
  value: RemoteAuthenticationState,
  secret: CookieSecret,
  scheme: string,
): Promise<string> {
  return sealCookie(
    value as unknown as Record<string, unknown>,
    'oidc-state+jwt',
    secret,
    scheme,
    nowSeconds() + STATE_TTL_SECONDS,
  )
}

export async function decodeState(
  cookie: string,
  secret: CookieSecret,
  scheme: string,
): Promise<RemoteAuthenticationState> {
  return unsealCookie<RemoteAuthenticationState>(cookie, 'oidc-state+jwt', secret, scheme)
}
