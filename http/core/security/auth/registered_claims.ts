/**
 * Registered JWT and OIDC claims that describe the token, not the user, and so stay out of the principal by default.
 */
export const REGISTERED_CLAIMS: ReadonlySet<string> = new Set([
  // `sub` is left out of this list on purpose: it identifies the user.
  'iss',
  'aud',
  'exp',
  'iat',
  'nbf',
  'jti',
  'nonce',
  'azp',
  'at_hash',
  'c_hash',
  'sid',
])
