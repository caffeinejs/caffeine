import { token } from '@caffeinejs/di'

import type { SeriesTokenStore } from '../internal/series_token.js'

/**
 * Keeps refresh tokens server-side, so that they can be revoked. Implement {@link SeriesTokenStore} and bind it under
 * the token of the same name.
 */
export interface RefreshTokenStore extends SeriesTokenStore {}

/** The key `RefreshTokenService` takes its store from. Nothing is bound under it by default. */
export const RefreshTokenStore = token<RefreshTokenStore>(Symbol.for('@caffeinejs/http:refresh-token-store'))
