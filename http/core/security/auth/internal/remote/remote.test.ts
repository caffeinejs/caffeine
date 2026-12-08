import { describe, expect, it } from 'vitest'

import type { IContext } from '../../../../../context.js'
import { ErrAuthConfiguration } from '../../errors.js'
import {
  RemoteAuthenticationHandler,
  type RemoteAuthenticationIdentity,
  type RemoteAuthenticationOptions,
} from './remote.js'

/** A strategy whose protocol is never reached: only what every strategy shares runs. */
class Strategy extends RemoteAuthenticationHandler<RemoteAuthenticationOptions> {
  protected async resolveIssuer(): Promise<string> {
    return 'https://provider.example.com'
  }

  protected async resolveAuthorizationEndpoint(): Promise<string> {
    return 'https://provider.example.com/authorize'
  }

  protected authorizationParams(): Record<string, string> {
    return {}
  }

  protected async exchangeAndBuildIdentity(): Promise<RemoteAuthenticationIdentity> {
    throw new Error('the protocol is not reached')
  }

  protected async resolvePKCEMethod(): Promise<'S256'> {
    return 'S256'
  }
}

function strategy(): Strategy {
  return new Strategy('Provider', {
    callbackURL: 'https://app.example.com/auth/provider',
    stateCookieName: '__provider_state',
  } as RemoteAuthenticationOptions)
}

describe('RemoteAuthenticationHandler', () => {
  // Only `Authentication(...)` wires the scheme a strategy signs in to: one built and used on its own has no session to
  // read, and must say so rather than report every request as signed out.
  describe('authenticate() — outside Authentication(...)', () => {
    it('refuses to authenticate, since it has no scheme to sign in to', async () => {
      const failure = await strategy()
        .authenticate({} as IContext)
        .then(
          () => undefined,
          (e: unknown) => e,
        )

      expect(failure).toBeInstanceOf(ErrAuthConfiguration)
      expect(failure).toMatchObject({ code: 'ERR_AUTH_CONFIGURATION' })
    })
  })
})
