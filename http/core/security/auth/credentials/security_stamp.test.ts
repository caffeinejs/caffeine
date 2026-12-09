import { describe, expect, it } from 'vitest'

import { Claim, Identity, Principal } from '../../identity.js'
import { buildCredentialPrincipal } from './credentials.js'
import { hasCurrentStamp, securityStampOf } from './security_stamp.js'
import type { CredentialUser } from './user_provider.js'

const USER: CredentialUser = { id: 'u1', securityStamp: 'stamp-1' }

function stamped(sub: string, stamp: string | undefined): Identity {
  return new Identity('Credentials', true, [new Claim('sub', sub, '')], 'roles', stamp)
}

describe('securityStampOf', () => {
  it('reads the stamp of the identity that holds the sub, not one a later identity carries', () => {
    const principal = new Principal(true, [
      new Identity('Google', true, [new Claim('sub', 'g-1', '')]),
      stamped('u1', 'stamp-1'),
    ])

    expect(securityStampOf(principal)).toBeUndefined()
    expect(securityStampOf(new Principal(true, stamped('u1', 'stamp-1')))).toBe('stamp-1')
  })

  // The first identity holding a `sub` is the one whose stamp counts, wherever it sits among the identities.
  it('reads the stamp of the sub identity when an identity without a sub comes first', () => {
    const principal = new Principal(true, [
      new Identity('Device', true, [new Claim('device', 'd-1', '')]),
      stamped('u1', 'stamp-1'),
    ])

    expect(securityStampOf(principal)).toBe('stamp-1')
    expect(hasCurrentStamp(principal, USER)).toBe(true)
  })

  it('finds none without a stamp, or with an empty one', () => {
    expect(securityStampOf(new Principal(true, stamped('u1', undefined)))).toBeUndefined()
    expect(securityStampOf(new Principal(true, stamped('u1', '')))).toBeUndefined()
  })

  // Only a user record gives an identity a stamp: a claim that happens to be named like one is just a claim.
  it('takes no stamp from the claims', () => {
    const principal = new Principal(
      true,
      new Identity('x', true, [new Claim('sub', 'u1', ''), new Claim('securityStamp', 'stamp-1', '')]),
    )

    expect(securityStampOf(principal)).toBeUndefined()
  })
})

describe('hasCurrentStamp', () => {
  it("holds for the user's id with the user's current stamp", () => {
    expect(hasCurrentStamp(new Principal(true, stamped('u1', 'stamp-1')), USER)).toBe(true)
  })

  it('fails for a stale stamp, for another user, and for a stamp on another identity than the sub', () => {
    expect(hasCurrentStamp(new Principal(true, stamped('u1', 'stamp-0')), USER)).toBe(false)
    expect(hasCurrentStamp(new Principal(true, stamped('u2', 'stamp-1')), USER)).toBe(false)
    expect(
      hasCurrentStamp(
        new Principal(true, [
          new Identity('Google', true, [new Claim('sub', 'u1', '')]),
          new Identity('x', true, [], 'roles', 'stamp-1'),
        ]),
        USER,
      ),
    ).toBe(false)
  })

  // A record without a stamp, as one written before stamps existed, proves nothing: an unstamped principal must not
  // pass because both sides lack one.
  it('fails for a user whose stamp is empty or missing', () => {
    const unstamped = new Principal(true, stamped('u1', undefined))

    expect(hasCurrentStamp(unstamped, { id: 'u1', securityStamp: '' })).toBe(false)
    expect(hasCurrentStamp(unstamped, { id: 'u1' } as CredentialUser)).toBe(false)
  })

  it('holds for the principal built from the user record', () => {
    expect(hasCurrentStamp(buildCredentialPrincipal(USER), USER)).toBe(true)
  })
})
