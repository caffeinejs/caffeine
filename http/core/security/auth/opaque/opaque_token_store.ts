import { token } from '@caffeinejs/di'

import type { IContext } from '../../../../context.js'
import type { Principal } from '../../identity.js'

/**
 * Looks up opaque bearer tokens, under the key of the same name. Return `null` for a token that is unknown, revoked or
 * expired: nothing else checks it.
 */
export interface OpaqueTokenStore {
  validate(token: string, ctx: IContext): Promise<Principal | null> | Principal | null
}

/**
 * The key an opaque scheme resolves its store from when `.store(...)` is not called. Nothing is bound under it by
 * default.
 */
export const OpaqueTokenStore = token<OpaqueTokenStore>(Symbol.for('@caffeinejs/http:opaque-token-store'))
