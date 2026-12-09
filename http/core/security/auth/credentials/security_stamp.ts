import type { Identity, Principal } from '../../identity.js'
import type { CredentialUser } from './user_provider.js'

/**
 * The stamp the principal's `sub` comes with: the `securityStamp` of the first identity that holds a `sub`. A value
 * that is not a non-empty string is none.
 */
export function securityStampOf(principal: Principal): string | undefined {
  const stamp = subjectIdentity(principal)?.securityStamp
  return typeof stamp === 'string' && stamp.length > 0 ? stamp : undefined
}

/**
 * Whether `principal` was built from `user`'s current record: its `sub` is the user's id and comes with the user's
 * current, non-empty `securityStamp`. A `validatePrincipal` hook can ask it to end sessions made before the stamp
 * changed.
 */
export function hasCurrentStamp(principal: Principal, user: CredentialUser): boolean {
  if (typeof user.securityStamp !== 'string' || user.securityStamp.length === 0) {
    return false
  }

  const sub = subjectIdentity(principal)?.claims.find(c => c.type === 'sub')?.value
  return sub === user.id && securityStampOf(principal) === user.securityStamp
}

function subjectIdentity(principal: Principal): Identity | undefined {
  return principal.identities.find(i => i.claims.some(c => c.type === 'sub'))
}
