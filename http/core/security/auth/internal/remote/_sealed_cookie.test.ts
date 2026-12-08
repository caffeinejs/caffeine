import { jwtDecrypt } from 'jose'
import { describe, it, expect } from 'vitest'

import { keyFor } from './_sealed_cookie.js'
import { decodeState, encodeState } from './state_store.js'

/** Cookies are sealed per strategy, so every codec call needs the scheme it belongs to. */
const SCHEME = 'OIDC'
const ISSUER = 'https://example.com'

const SECRET = 'test-session-secret-at-least-32-chars!!'

describe('state cookie confidentiality', () => {
  const STATE = {
    state: 's',
    nonce: 'secret-nonce',
    codeVerifier: 'super-secret-verifier',
    pkceMethod: 'S256',
    returnTo: '/inbox',
    scheme: SCHEME,
    issuer: ISSUER,
  } as const

  it('is a five-segment JWE using dir + A256GCM', async () => {
    const token = await encodeState(STATE, SECRET, SCHEME)
    const [header, encryptedKey] = token.split('.')

    expect(token.split('.')).toHaveLength(5)
    // `dir` uses the derived key straight, so there is no wrapped key segment.
    expect(encryptedKey).toBe('')
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toMatchObject({
      alg: 'dir',
      enc: 'A256GCM',
      typ: 'oidc-state+jwt',
    })
  })

  // Uses the real derivation rather than replicating it: a test that reimplements the thing it checks stops testing
  // anything the moment the two drift.
  it('seals state under the key of its purpose and the strategy that minted it', async () => {
    const token = await encodeState(STATE, SECRET, SCHEME)

    await expect(jwtDecrypt(token, await keyFor(SECRET, 'oidc-state+jwt', SCHEME))).resolves.toBeDefined()
    await expect(jwtDecrypt(token, await keyFor(SECRET, 'oidc-state+jwt', 'Another'))).rejects.toThrow()
  })

  it('hides the PKCE code_verifier, the nonce and the return path carried by the state cookie', async () => {
    const token = await encodeState(STATE, SECRET, SCHEME)

    for (const hidden of [STATE.codeVerifier, STATE.nonce, STATE.returnTo]) {
      expect(token).not.toContain(hidden)
      // Nor after naively base64url-decoding every segment, which is all a JWS would have required.
      expect(
        token
          .split('.')
          .map(s => Buffer.from(s, 'base64url').toString('utf8'))
          .join(''),
      ).not.toContain(hidden)
    }
    await expect(decodeState(token, SECRET, SCHEME)).resolves.toMatchObject({
      codeVerifier: 'super-secret-verifier',
    })
  })
})
