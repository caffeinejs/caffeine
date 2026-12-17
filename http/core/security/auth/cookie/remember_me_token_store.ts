import { token } from '@caffeinejs/di'

import type { SeriesTokenStore } from '../internal/series_token.js'

/**
 * Persists durable remember-me credentials so they survive session expiry and can be revoked server-side.
 *
 * The contract is {@link SeriesTokenStore}'s. Register an implementation under the token of the same name, which is not
 * the one refresh tokens use, so an application can keep the two apart:
 *
 * ```ts
 * @Injectable(RememberMeTokenStore, [Database])
 * class DbRememberMeTokenStore implements RememberMeTokenStore {
 *   constructor(private readonly db: Database) {}
 *   // create, findBySeries, rotate, remove and removeBySubject
 * }
 * ```
 */
export interface RememberMeTokenStore extends SeriesTokenStore {}

/**
 * The key a cookie scheme with `rememberMe()` on resolves its store from. Nothing is bound under it by default.
 */
export const RememberMeTokenStore = token<RememberMeTokenStore>(Symbol.for('@caffeinejs/http:remember-me-token-store'))
