import { ErrHTTPUnauthorized, type IContext } from '@caffeinejs/http'

/**
 * The signed-in customer's subject, which owns the orders they place and the payments they make.
 *
 * @throws {@link ErrHTTPUnauthorized} when the caller carries no `sub` claim with a string value.
 */
export function customerOf(ctx: IContext): string {
  const sub = ctx.user.findFirst('sub')?.value
  // Never undefined: Prisma drops a filter whose value is undefined, and a query scoped by it would match every row.
  if (typeof sub !== 'string' || sub === '') {
    throw new ErrHTTPUnauthorized('Cannot identify the customer: the signed-in caller has no subject')
  }

  return sub
}
