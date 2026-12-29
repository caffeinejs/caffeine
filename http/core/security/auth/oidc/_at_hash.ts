import { createHash, timingSafeEqual } from 'node:crypto'

import { errMessage } from '@caffeinejs/std/err'

import { redactPii } from '../internal/remote/pii.js'
import { ErrOIDCCallback } from './errors.js'

/** The digest an id_token's signing algorithm implies for its hash claims. */
function digestFor(alg: string): string {
  if (alg.endsWith('512')) {
    return 'sha512'
  }
  if (alg.endsWith('384')) {
    return 'sha384'
  }
  return 'sha256'
}

/**
 * Computes the OIDC hash of a token: base64url of the left-most half of its digest.
 */
export function accessTokenHash(accessToken: string, alg: string): string {
  const digest = createHash(digestFor(alg)).update(accessToken, 'ascii').digest()
  return digest.subarray(0, digest.length / 2).toString('base64url')
}

/**
 * Checks an `at_hash` claim against the access token.
 *
 * @throws ErrOIDCCallback when they do not match.
 */
export function assertAccessTokenHash(accessToken: string, atHash: string, alg: string, showPii = false): void {
  const computed = accessTokenHash(accessToken, alg)
  const expected = Buffer.from(computed)
  const actual = Buffer.from(atHash)

  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new ErrOIDCCallback(
      errMessage(
        'Cannot process OIDC callback: at_hash does not match the access token' +
          ` (expected ${redactPii('at_hash', computed, showPii)},` +
          ` received ${redactPii('at_hash', atHash, showPii)})`,
      )
        .reference('@caffeinejs/http', ErrOIDCCallback)
        .build(),
    )
  }
}
