import { Claim, Identity, Principal, type IContext } from '@caffeinejs/http'
import { describe, expect, it } from 'vitest'

import { customerOf } from './customer.js'

const signedIn = (claims: Claim[]) =>
  ({ user: new Principal(true, [new Identity('GitHub', true, claims)]) }) as IContext

describe('customerOf', () => {
  it("answers the signed-in caller's subject", () => {
    expect(customerOf(signedIn([new Claim('sub', '4242', 'github')]))).toBe('4242')
  })

  // Read as undefined, the subject dropped out of every query it filters: Prisma ignores a field whose value is
  // undefined, so any order would read, cancel and pay as the caller's own.
  it('refuses a caller with no subject as unauthorized', () => {
    expect(() => customerOf(signedIn([]))).toThrow(
      expect.objectContaining({ code: 'ERR_HTTP_UNAUTHORIZED', statusCode: 401 }),
    )
  })
})
