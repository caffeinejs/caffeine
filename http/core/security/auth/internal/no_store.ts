import type { IContext } from '../../../../context.js'

/** Marks a response that sets a session cookie or carries a sign-in URL as not to be stored by any cache. */
export function noStore(ctx: IContext): void {
  ctx.header('cache-control', 'no-store')
}
