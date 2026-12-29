import { createHash, randomBytes } from 'node:crypto'

import { errMessage } from '@caffeinejs/std/err'

import { ErrOAuthConfiguration } from './errors.js'

export function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url')
}

export function generateCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

/** Picks the PKCE challenge method: S256, unless the provider advertises only `plain` and `allowPlain` accepts it. */
export function selectPKCEMethod(supported?: string[], allowPlain = false): 'S256' | 'plain' {
  if (!supported || supported.includes('S256')) {
    return 'S256'
  }

  if (supported.includes('plain')) {
    if (!allowPlain) {
      throw new ErrOAuthConfiguration(
        errMessage(
          'Cannot configure authentication: provider advertises only the "plain" PKCE method — ' +
            'enable allowPlainPKCE to accept it',
        )
          .reference('@caffeinejs/http', ErrOAuthConfiguration)
          .build(),
      )
    }

    return 'plain'
  }

  // The provider published a list and neither method is on it. Sending S256 anyway risks the
  // provider ignoring `code_challenge` outright, which silently removes PKCE from the flow —
  // the one outcome worse than refusing to start.
  throw new ErrOAuthConfiguration(
    errMessage(
      'Cannot configure authentication: provider advertises no supported PKCE method ' +
        `(advertised: ${supported.join(', ')})`,
    )
      .reference('@caffeinejs/http', ErrOAuthConfiguration)
      .build(),
  )
}
