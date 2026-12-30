import type { IContext } from '../../../../context.js'
import type { Principal } from '../../identity.js'

/**
 * Decides whether a valid session is still accepted, for a check that needs dependencies. Bind the class, and hand its
 * key to `validatePrincipal(...)`.
 */
export interface PrincipalValidator {
  /** Return the principal or a replacement, or `null` to end the session. */
  validate(ctx: IContext, principal: Principal): Promise<Principal | null> | Principal | null
}
