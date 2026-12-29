import { errMessage } from '@caffeinejs/std/err'

import type { Claim } from '../../identity.js'
import { ErrAuthConfiguration } from '../errors.js'

/** A user record a {@link UserProvider} finds, with the claims to place on the principal. */
export interface CredentialUser {
  id: string
  /**
   * A random, unguessable value stored with the user. Replace it whenever the user's credentials or access change, such
   * as a new password or a disabled account: remembered sign-ins and refresh tokens issued before are then refused.
   */
  securityStamp: string
  /** Absent for a user without a password, such as one who only signs in through a provider: password sign-in is refused. */
  passwordHash?: string
  claims?: Claim[]
}

/**
 * Finds the application's users for the schemes that sign them in. Extend it, and bind the class under the
 * `UserProvider` key.
 */
export abstract class UserProvider {
  abstract findByIdentifier(identifier: string): Promise<CredentialUser | null> | CredentialUser | null

  /** Finds a user by id, the principal's `sub`. Override it to use durable remember-me: the default throws. */
  findById(_id: string): Promise<CredentialUser | null> | CredentialUser | null {
    throw new Error('UserProvider.findById must be implemented to use durable remember-me')
  }

  /**
   * Finds the application user linked to a provider's user, or `null` when none is. Override it to use an OAuth
   * strategy with `localUsers`.
   *
   * @param scheme - The name of the OAuth strategy.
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
