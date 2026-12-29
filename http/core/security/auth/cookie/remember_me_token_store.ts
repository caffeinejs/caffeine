import { token } from '@caffeinejs/di'

import type { SeriesTokenStore } from '../internal/series_token.js'

/**
 * Keeps remember-me credentials server-side, so that they outlive a session and can be revoked. Implement
 * {@link SeriesTokenStore} and bind it under the token of the same name.
 */
export interface RememberMeTokenStore extends SeriesTokenStore {}

/**
 * The key a cookie scheme with `rememberMe()` on resolves its store from. Nothing is bound under it by default.
 */
export const RememberMeTokenStore = token<RememberMeTokenStore>(Symbol.for('@caffeinejs/http:remember-me-token-store'))
