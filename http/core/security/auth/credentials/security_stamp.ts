import type { Identity, Principal } from '../../identity.js'
import type { CredentialUser } from './user_provider.js'

/** The `securityStamp` of the first identity that holds a `sub`, or `undefined` when it has none. */
export function securityStampOf(principal: Principal): string | undefined {
  const stamp = subjectIdentity(principal)?.securityStamp
  return typeof stamp === 'string' && stamp.length > 0 ? stamp : undefined
}

/**
 * Whether `principal` was built from `user`'s current record: the same id, with the same `securityStamp`. Ask it in a
 * `validatePrincipal` hook to end sessions made before the stamp changed.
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
