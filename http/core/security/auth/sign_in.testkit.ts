import type { PrincipalMapper } from '../identity.js'
import { CookieAuthenticationHandler } from './cookie/cookie.js'
import { CookieAuthenticationOptionsBuilder } from './cookie/cookie_options.js'
import type { RemoteAuthenticationHandler, RemoteAuthenticationOptions } from './internal/remote/remote.js'
import { AuthenticationSchemeProvider } from './scheme_provider.js'
import { AuthenticationService } from './service.js'

export const SIGN_IN_SECRET = 'sign-in-testkit-secret-at-least-32-chars'

/**
 * Wires an OAuth strategy built in a test to a cookie scheme named `Cookie`, the way the authentication builder does,
 * and returns the service both are reached through. The session a callback signs in is read with
 * `service.authenticate(ctx, 'Cookie')`, or through the strategy with `service.authenticate(ctx, <strategy>)`.
 */
export function wireSignIn(
  strategy: RemoteAuthenticationHandler<RemoteAuthenticationOptions>,
  options: { cookie?: (b: CookieAuthenticationOptionsBuilder) => void; mapper?: PrincipalMapper } = {},
): { service: AuthenticationService; cookie: CookieAuthenticationHandler } {
  const builder = new CookieAuthenticationOptionsBuilder().sessionSecret(SIGN_IN_SECRET).secure(false)
  options.cookie?.(builder)

  const cookie = new CookieAuthenticationHandler('Cookie', builder.build())
  const provider = new AuthenticationSchemeProvider(
    new Map([
      ['Cookie', { get: () => cookie }],
      [strategy.schemeName, { get: () => strategy }],
    ]),
    { defaultAuthenticateScheme: 'Cookie' },
  )
  const mapper = options.mapper
  const service = new AuthenticationService(provider, mapper === undefined ? undefined : { get: () => mapper })

  strategy.setSignIn(service, 'Cookie', provider.schemeFor('Cookie')!)

  return { service, cookie }
}
