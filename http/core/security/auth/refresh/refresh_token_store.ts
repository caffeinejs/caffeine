import { token } from '@caffeinejs/di'

import type { SeriesTokenStore } from '../internal/series_token.js'

/**
 * Persists durable refresh tokens for the bearer refresh-token grant so they survive access-token expiry and can be
 * revoked server-side.
 *
 * The contract is {@link SeriesTokenStore}'s. Register an implementation under the token of the same name:
 *
 * ```ts
 * @Injectable(RefreshTokenStore, [Database])
 * class DbRefreshTokenStore implements RefreshTokenStore {
 *   constructor(private readonly db: Database) {}
 *   // create, findBySeries, rotate, remove and removeBySubject
 * }
 * ```
 */
export interface RefreshTokenStore extends SeriesTokenStore {}

/** The key `RefreshTokenService` takes its store from. Nothing is bound under it by default. */
export const RefreshTokenStore = token<RefreshTokenStore>(Symbol.for('@caffeinejs/http:refresh-token-store'))
