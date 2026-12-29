import { errMessage } from '@caffeinejs/std/err'

import { ErrCaffeineWebApplication } from '../../error/common.js'

/**
 * Thrown when a scheme name does not resolve to a registered handler: at start-up for a name a route or a default uses,
 * and on the request for one chosen there.
 */
export class ErrAuthSchemeNotFound extends ErrCaffeineWebApplication {
  // `registered` is tolerated as absent rather than required: this constructor runs while reporting
  // another failure, and an error that throws on its way to being thrown replaces a precise diagnostic
  // with an inscrutable one.
  constructor(scheme: string, registered?: readonly string[]) {
    super(
      errMessage(
        `Cannot resolve authentication scheme "${scheme}": no handler is registered under that name` +
          (registered === undefined
            ? ''
            : registered.length > 0
              ? ` (registered: ${registered.map(name => `"${name}"`).join(', ')})`
              : ' (no schemes are registered)'),
      )
        .reference('@caffeinejs/http', ErrAuthSchemeNotFound)
        .build(),
      'ERR_AUTH_SCHEME_NOT_FOUND',
    )
    this.name = 'ErrAuthSchemeNotFound'
  }
}

/**
 * Reported when a cookie scheme cannot read a session from its session store, so the request is not authenticated.
 * `cause` is the store's own error.
 */
export class ErrAuthSessionStoreUnavailable extends ErrCaffeineWebApplication {
  constructor(scheme: string, cause: unknown) {
    super(
      errMessage(`Cannot read the session of cookie scheme "${scheme}": the session store is unavailable`)
        .reference('@caffeinejs/http', ErrAuthSessionStoreUnavailable)
        .build(),
      'ERR_AUTH_SESSION_STORE_UNAVAILABLE',
    )
    this.name = 'ErrAuthSessionStoreUnavailable'
    this.cause = cause
  }
}

/** Thrown when the authentication settings, or what the application supplies to a scheme, cannot work. */
export class ErrAuthConfiguration extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_AUTH_CONFIGURATION')
    this.name = 'ErrAuthConfiguration'
  }
}

/** Thrown at start-up when a route is protected and `Authentication(...)` is not installed. */
export class ErrAuthenticationRequired extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage(
        'Cannot start application: routes are protected but authentication is not configured: call ' +
          '".install(Authentication(auth => ...))" and ".use(authentication())" on the application',
      )
        .reference('@caffeinejs/http', ErrAuthenticationRequired)
        .build(),
      'ERR_AUTHENTICATION_REQUIRED',
    )
    this.name = 'ErrAuthenticationRequired'
  }
}

/**
 * Thrown at start-up when a gate registers on a server whose cookies are off while a scheme keeps its session in a
 * cookie.
 */
export class ErrAuthenticationCookies extends ErrCaffeineWebApplication {
  constructor(scheme: string) {
    super(
      errMessage(
        `Cannot start application: authentication scheme "${scheme}" keeps its session in a cookie, and cookies are ` +
          'disabled on this server',
      )
        .solutions('Turn cookies back on with ".cookie(k => k.enabled(true))"')
        .reference('@caffeinejs/http', ErrAuthenticationCookies)
        .build(),
      'ERR_AUTHENTICATION_COOKIES',
    )
    this.name = 'ErrAuthenticationCookies'
  }
}

/**
 * Thrown at start-up when a route requires authentication and no gate covers it. Installing `Authentication(...)` is
 * not enough: register a gate with `.use(authentication())`.
 */
export class ErrAuthenticationGateRequired extends ErrCaffeineWebApplication {
  constructor(routes: readonly string[], ...solutions: string[]) {
    const one = routes.length === 1
    const named = routes
      .slice(0, 5)
      .map(route => `"${route}"`)
      .join(', ')
    const more = routes.length > 5 ? ` and ${routes.length - 5} more` : ''

    super(
      errMessage(
        `Cannot start application: ${one ? 'route' : 'routes'} ${named}${more} ${one ? 'requires' : 'require'} ` +
          `authentication and no authentication gate covers ${one ? 'it' : 'them'}`,
      )
        .solutions(
          'Register the gate on the application, where it covers every route of its own server: ' +
            '".use(authentication())"',
          'Or, for a route a listener serves, register one on that listener: ' +
            '".listener(name, l => l.use(authentication()))"',
          'Or register one on the router holding the route: "router.use(authentication())"',
          'Or open the route to anyone: "@AllowAnonymous()" or ".authorize({ allowAnonymous: true })" where it ' +
            'is declared',
          ...solutions,
        )
        .reference('@caffeinejs/http', ErrAuthenticationGateRequired)
        .build(),
      'ERR_AUTHENTICATION_GATE_REQUIRED',
    )
    this.name = 'ErrAuthenticationGateRequired'
  }
}
