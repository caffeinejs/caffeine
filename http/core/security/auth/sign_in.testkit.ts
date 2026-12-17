import type { PrincipalMapper } from '../identity.js'
import { CookieAuthenticationHandler } from './cookie/cookie.js'
import { CookieAuthenticationOptionsBuilder } from './cookie/cookie_options.js'
import { RememberMeTokenStore } from './cookie/remember_me_token_store.js'
import type { UserProvider } from './credentials/user_provider.js'
import type { RemoteAuthenticationHandler, RemoteAuthenticationOptions } from './internal/remote/remote.js'
import type { SeriesTokenRecord, SeriesTokenRotation } from './internal/series_token.js'
import { AuthenticationSchemeProvider } from './scheme_provider.js'
import { AuthenticationService } from './service.js'

export const SIGN_IN_SECRET = 'sign-in-testkit-secret-at-least-32-chars'

/** An in-memory remember-me store for strategy tests: every record kept as written, readable through `records`. */
export class MemoryRememberMeTokenStore implements RememberMeTokenStore {
  readonly records = new Map<string, SeriesTokenRecord>()

  create(record: SeriesTokenRecord): void {
    this.records.set(record.series, { ...record })
  }

  findBySeries(series: string): SeriesTokenRecord | null {
    const record = this.records.get(series)
    return record === undefined ? null : { ...record }
  }

  rotate(series: string, expectedTokenHash: string, rotation: SeriesTokenRotation): boolean {
    const record = this.records.get(series)
    if (record === undefined || record.tokenHash !== expectedTokenHash) {
      return false
    }

    Object.assign(record, rotation)
    return true
  }

  remove(series: string): void {
    this.records.delete(series)
  }

  removeBySubject(subject: string): void {
    for (const [series, record] of this.records) {
      if (record.subject === subject) {
        this.records.delete(series)
      }
    }
  }
}

/**
 * Wires an OAuth strategy built in a test to a cookie scheme named `Cookie`, the way the authentication builder does,
 * and returns the service both are reached through. The session a callback signs in is read with
 * `service.authenticate(ctx, 'Cookie')`, or through the strategy with `service.authenticate(ctx, <strategy>)`.
 *
 * `users` is the user provider a strategy with `localUsers` looks users up in; `remember` turns the cookie's durable
 * remember-me on with that store, and needs `users`.
 */
export function wireSignIn(
  strategy: RemoteAuthenticationHandler<RemoteAuthenticationOptions>,
  options: {
    cookie?: (b: CookieAuthenticationOptionsBuilder) => void
    mapper?: PrincipalMapper
    users?: UserProvider
    remember?: RememberMeTokenStore
  } = {},
): { service: AuthenticationService; cookie: CookieAuthenticationHandler } {
  const { users, remember } = options
  if (remember !== undefined && users === undefined) {
    throw new Error('wireSignIn: remember needs users')
  }

  const builder = new CookieAuthenticationOptionsBuilder().sessionSecret(SIGN_IN_SECRET).secure(false)
  if (remember !== undefined) {
    builder.rememberMe()
  }
  options.cookie?.(builder)

  const cookie = new CookieAuthenticationHandler('Cookie', builder.build())
  if (remember !== undefined && users !== undefined) {
    cookie.setRememberDeps({ get: () => remember }, { get: () => users })
  }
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
  if (users !== undefined) {
    strategy.setUserProvider({ get: () => users })
  }

  return { service, cookie }
}
