/** How a client authenticates to the token endpoint. */
export type TokenEndpointAuthMethod = 'client_secret_basic' | 'client_secret_post'

/**
 * The HTTP Basic credentials for the token endpoint, each part form-urlencoded before they are joined, as RFC 6749
 * §2.3.1 requires.
 */
export function basicAuthHeader(clientID: string, clientSecret: string): string {
  const credentials = `${formURLEncode(clientID)}:${formURLEncode(clientSecret)}`
  return `Basic ${Buffer.from(credentials).toString('base64')}`
}

/**
 * Encodes a value as `application/x-www-form-urlencoded`, which `encodeURIComponent` does not: it leaves `!~'()` as
 * they are.
 */
function formURLEncode(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2)
}
