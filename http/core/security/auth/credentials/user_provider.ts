import { errMessage } from '@caffeinejs/std/err'

import type { Claim } from '../../identity.js'
import { ErrAuthConfiguration } from '../errors.js'

/**
 * A user record resolved by a {@link UserProvider}, carrying just what credential verification needs:
 * a stable id, the stored password hash, and any extra claims (roles, email, …) to place on the
 * resulting principal. Persistence-only — no verification logic lives here.
 */
export interface CredentialUser {
  id: string
  /**
   * A random, unguessable value the application stores with the user and replaces whenever the user's credentials or
   * access change: a new password, a disabled account, a removed login. A remembered sign-in or a refresh token issued
   * under an older stamp is refused.
   */
  securityStamp: string
  /** Absent for a user without a password, such as one who only signs in through a provider: password sign-in is refused. */
  passwordHash?: string
  claims?: Claim[]
}

/**
 * Looks a user up by a login identifier (email, username, …) for the credential flow.
 *
 * Abstract class rather than an interface so it is a runtime value: it doubles as the DI token and the
 * base class. Extend it and bind the concrete type to the `UserProvider` token
 * (`bind(DbUserProvider).toSelf().extends()`), exactly like `OpaqueTokenStore`. The provider only
 * *finds*; `CredentialsService` runs the password verification.
 */
export abstract class UserProvider {
  abstract findByIdentifier(identifier: string): Promise<CredentialUser | null> | CredentialUser | null

  /**
   * Look a user up by id (the `sub` claim) rather than a login identifier.
   *
   * Only used by durable cookie remember-me, which reloads the user to rebuild a fresh session after
   * the session cookie expires. Throws by default so credential-only providers need not implement it;
   * override it when enabling durable remember-me.
   */
  findById(_id: string): Promise<CredentialUser | null> | CredentialUser | null {
    throw new Error('UserProvider.findById must be implemented to use durable remember-me')
  }

  /**
   * Looks up the application user linked to a provider's user: `scheme` is the OAuth strategy's name, `subject` the
   * provider's identifier for the user. `null` when none is linked.
   *
   * Used by an OAuth strategy with `localUsers` on. Throws by default; override it to use that option.
   *
   * @throws ErrAuthConfiguration when not overridden.
   */
  findByLogin(scheme: string, _subject: string): Promise<CredentialUser | null> | CredentialUser | null {
    throw new ErrAuthConfiguration(
      errMessage(
        `Cannot map a "${scheme}" sign-in to an application user: the bound UserProvider does not implement "findByLogin"`,
      )
        .solutions(
          'Override "findByLogin(scheme, subject)" in the bound UserProvider',
          `Or turn "localUsers" off on "${scheme}"`,
        )
        .reference('@caffeinejs/http', ErrAuthConfiguration)
        .build(),
    )
  }
}
