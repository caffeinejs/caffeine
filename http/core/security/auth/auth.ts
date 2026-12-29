import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { AuthenticationBuilder } from './builder.js'

/**
 * The authentication feature: schemes, credentials, refresh tokens, and the services an application injects. It
 * authenticates no request by itself: add the gate with `.use(authentication())`.
 *
 * @example
 * ```ts
 * createWebApplication()
 *   .install(Authentication((a, { config }) => a.config(config.app.auth).addJWTBearer(j => j.secret(SECRET))))
 *   .use(authentication())
 * ```
 */
export function Authentication<C = unknown>(configure: FeatureConfigurer<AuthenticationBuilder<C>, C>): Feature<C> {
  return new AuthenticationBuilder<C>(configure as never)
}
