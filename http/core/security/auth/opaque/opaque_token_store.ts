import { token } from '@caffeinejs/di'

import type { IContext } from '../../../../context.js'
import type { Principal } from '../../identity.js'

/**
 * Server-side lookup for opaque (non-JWT) bearer tokens.
 *
 * Register an implementation under the token of the same name, and the opaque scheme resolves it from the container:
 *
 * ```ts
 * @Injectable(OpaqueTokenStore, [Database])
 * class DbOpaqueTokenStore implements OpaqueTokenStore {
 *   constructor(private readonly db: Database) {}
 *
 *   async validate(token: string) { ... }
 * }
 *
 * app.install(Authentication(auth => auth.addOpaqueToken()))
 * ```
 *
 * The store owns hashing, lookup, revocation and expiry: return `null` for any token that is unknown,
 * revoked, or expired. It builds the `Principal` itself (roles, `scope` claims, etc.) via the
 * `Identity`/`Claim`/`Principal` API.
 */
export interface OpaqueTokenStore {
  validate(token: string, ctx: IContext): Promise<Principal | null> | Principal | null
}

/**
 * The key an opaque scheme resolves its store from when `.store(...)` is not called. Nothing is bound under it by
 * default.
 */
export const OpaqueTokenStore = token<OpaqueTokenStore>(Symbol.for('@caffeinejs/http:opaque-token-store'))
