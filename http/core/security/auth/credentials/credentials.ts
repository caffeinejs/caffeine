import { errMessage } from '@caffeinejs/std/err'

import { Claim, Identity, Principal } from '../../identity.js'
import { ErrAuthConfiguration } from '../errors.js'
import type { PasswordHasher } from './password_hasher.js'
import type { CredentialUser, UserProvider } from './user_provider.js'

export interface CredentialsServiceOptions {
  /** Authentication type stamped on the resulting identity. Default `'Credentials'`. */
  scheme?: string
  /** Claim type treated as the role claim on the resulting identity. Default `'roles'`. */
  roleClaimType?: string
}

/**
 * Builds the authenticated {@link Principal} of a user: a `sub` claim from the id, the user's own claims, and the
 * user's `securityStamp`.
 *
 * @throws ErrAuthConfiguration when the user has no `securityStamp`, or an empty one.
 */
export function buildCredentialPrincipal(user: CredentialUser, options: CredentialsServiceOptions = {}): Principal {
  if (typeof user.securityStamp !== 'string' || user.securityStamp.length === 0) {
    throw new ErrAuthConfiguration(
      errMessage(`Cannot build a principal for user "${user.id}": its "securityStamp" is missing or empty`)
        .solutions('Store a random "securityStamp" with every user and return it from the UserProvider')
        .reference('@caffeinejs/http', ErrAuthConfiguration)
        .build(),
    )
  }

  const claims = [new Claim('sub', user.id, ''), ...(user.claims ?? [])]
  const identity = new Identity(
    options.scheme ?? 'Credentials',
    true,
    claims,
    options.roleClaimType ?? 'roles',
    user.securityStamp,
  )
  return new Principal(true, identity)
}

// Plaintext fed to the decoy hash for the unknown-user timing path. Value is irrelevant — it only has
// to make the hasher do the same work it would for a real user so lookups do not leak which succeeded.
const DECOY_PASSWORD = 'caffeine.credentials.decoy'

/**
 * Verifies a username and a password, and builds the user's {@link Principal}. Persist it with
 * `AuthenticationService.persist`, or issue a token for it.
 */
export class CredentialsService {
  readonly #provider: UserProvider
  readonly #hasher: PasswordHasher
  readonly #scheme: string
  readonly #roleClaimType: string

  // Lazily-computed decoy hash reused across unknown-user attempts to equalize timing without hashing
  // a fresh decoy every call. Derived from the bound hasher, so it tracks a custom hasher's cost.
  #decoy: string | undefined

  constructor(provider: UserProvider, hasher: PasswordHasher, options: CredentialsServiceOptions) {
    this.#provider = provider
    this.#hasher = hasher
    this.#scheme = options.scheme ?? 'Credentials'
    this.#roleClaimType = options.roleClaimType ?? 'roles'
  }

  /**
   * Returns the user's {@link Principal}, or `null` when the user is unknown, has no password, or the password does not
   * match.
   *
   * @throws ErrAuthConfiguration when the user has no `securityStamp`, or an empty one.
   */
  async attempt(identifier: string, password: string): Promise<Principal | null> {
    return (await this.attemptWithRehash(identifier, password))?.principal ?? null
  }

  /**
   * {@link attempt}, plus whether the stored hash should be replaced. Hash the password again and store the result
   * while the password is at hand.
   *
   * @throws ErrAuthConfiguration when the user has no `securityStamp`, or an empty one.
   *
   * @example
   * ```ts
   * const result = await creds.attemptWithRehash(email, password)
   * if (result?.needsRehash) {
   *   await users.updatePasswordHash(result.userID, await hasher.hash(password))
   * }
   * ```
   */
  async attemptWithRehash(
    identifier: string,
    password: string,
  ): Promise<{ principal: Principal; userID: string; needsRehash: boolean } | null> {
    const user = await this.#provider.findByIdentifier(identifier)

    if (!user || user.passwordHash === undefined) {
      this.#decoy ??= await this.#hasher.hash(DECOY_PASSWORD)
      await this.#hasher.verify(password, this.#decoy)
      return null
    }

    const ok = await this.#hasher.verify(password, user.passwordHash)
    if (!ok) {
      return null
    }

    return {
      principal: buildCredentialPrincipal(user, { scheme: this.#scheme, roleClaimType: this.#roleClaimType }),
      userID: user.id,
      needsRehash: this.#hasher.needsRehash(user.passwordHash),
    }
  }
}
