import { describe, expect, it } from 'vitest'

import { ErrAuthConfiguration } from '../errors.js'
import { type CredentialUser, UserProvider } from './user_provider.js'

class PasswordOnly extends UserProvider {
  findByIdentifier(): CredentialUser | null {
    return null
  }
}

describe('UserProvider', () => {
  // A strategy that maps provider users to application users cannot guess the link: a provider that never said how
  // to find one fails the sign-in instead of signing the provider's user in as someone else.
  it('refuses to map a provider login unless findByLogin is implemented', () => {
    let error: unknown
    try {
      void new PasswordOnly().findByLogin('Google', 'g-1')
    } catch (e) {
      error = e
    }

    expect(error).toBeInstanceOf(ErrAuthConfiguration)
    expect((error as ErrAuthConfiguration).code).toBe('ERR_AUTH_CONFIGURATION')
  })
})
