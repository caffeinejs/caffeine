import { Hour, MAX_TIMER_DELAY, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { describe, it, expect } from 'vitest'

import { ErrOIDCConfiguration } from './errors.js'
import { OIDCAuthenticationOptionsBuilder } from './options.js'

/** Cookie defaults are namespaced by strategy, so build() needs the scheme. */
const SCHEME = 'OIDC'

function minimal() {
  return new OIDCAuthenticationOptionsBuilder()
    .clientID('cid')
    .clientSecret('csecret')
    .sessionSecret('session-secret-at-least-32-chars!!')
    .callbackURL('https://app.example.com/auth/callback')
    .discoveryURL('https://accounts.example.com')
    .issuer('https://accounts.example.com')
}

describe('OIDCAuthenticationOptionsBuilder.build(SCHEME)', () => {
  it('throws without clientID', () => {
    expect(() =>
      new OIDCAuthenticationOptionsBuilder()
        .clientSecret('s')
        .sessionSecret('s'.repeat(32))
        .callbackURL('https://x.com/cb')
        .discoveryURL('https://x.com')
        .issuer('https://x.com')
        .build(SCHEME),
    ).toThrow('clientID is required')
  })

  it('throws without clientSecret', () => {
    expect(() =>
      new OIDCAuthenticationOptionsBuilder()
        .clientID('id')
        .sessionSecret('s'.repeat(32))
        .callbackURL('https://x.com/cb')
        .discoveryURL('https://x.com')
        .issuer('https://x.com')
        .build(SCHEME),
    ).toThrow('clientSecret is required')
  })

  it('throws without sessionSecret', () => {
    expect(() =>
      new OIDCAuthenticationOptionsBuilder()
        .clientID('id')
        .clientSecret('s')
        .callbackURL('https://x.com/cb')
        .discoveryURL('https://x.com')
        .issuer('https://x.com')
        .build(SCHEME),
    ).toThrow('sessionSecret is required')
  })

  it('throws without callbackURL', () => {
    expect(() =>
      new OIDCAuthenticationOptionsBuilder()
        .clientID('id')
        .clientSecret('s')
        .sessionSecret('s'.repeat(32))
        .discoveryURL('https://x.com')
        .issuer('https://x.com')
        .build(SCHEME),
    ).toThrow('callbackURL is required')
  })

  it('throws without discoveryURL or manual endpoints', () => {
    expect(() =>
      new OIDCAuthenticationOptionsBuilder()
        .clientID('id')
        .clientSecret('s')
        .sessionSecret('s'.repeat(32))
        .callbackURL('https://x.com/cb')
        .build(SCHEME),
    ).toThrow('provide discoveryURL or all of')
  })

  it('throws with only partial manual endpoints', () => {
    expect(() =>
      new OIDCAuthenticationOptionsBuilder()
        .clientID('id')
        .clientSecret('s')
        .sessionSecret('s'.repeat(32))
        .callbackURL('https://x.com/cb')
        .authorizationEndpoint('https://x.com/auth')
        .tokenEndpoint('https://x.com/token')
        .build(SCHEME),
    ).toThrow('provide discoveryURL or all of')
  })

  it('succeeds with discoveryURL', () => {
    const opts = minimal().build(SCHEME)
    expect(opts.clientID).toBe('cid')
    expect(opts.discoveryURL).toBe('https://accounts.example.com')
  })

  it('succeeds with full manual endpoints', () => {
    const opts = new OIDCAuthenticationOptionsBuilder()
      .clientID('cid')
      .clientSecret('s')
      .sessionSecret('s'.repeat(32))
      .callbackURL('https://app.example.com/cb')
      .authorizationEndpoint('https://x.com/auth')
      .tokenEndpoint('https://x.com/token')
      .jwksURI('https://x.com/jwks')
      .issuer('https://x.com')
      .build(SCHEME)
    expect(opts.authorizationEndpoint).toBe('https://x.com/auth')
    expect(opts.issuer).toBe('https://x.com')
  })

  it('applies defaults for optional fields', () => {
    const opts = minimal().build(SCHEME)
    // https callback -> secure -> __Host- prefixed names
    expect(opts.sessionCookieName).toBe('__Host-oidc_OIDC_session')
    expect(opts.sessionCookieTTL).toBe(1 * Hour)
    expect(opts.stateCookieName).toBe('__Host-oidc_OIDC_state')
    expect(opts.defaultRedirectPath).toBe('/')
    expect(opts.roleClaimType).toBe('roles')
    expect(opts.allowPlainPKCE).toBe(false)
    expect(opts.clockTolerance).toBe(1 * Minute)
    expect(opts.httpTimeout).toBe(5 * Second)
    // Data minimisation: profile and email are opt-in, not default.
    expect(opts.scopes).toEqual(['openid'])
    // PII stays out of diagnostics unless explicitly revealed.
    expect(opts.showPii).toBe(false)
    // Secure by default: the callbackURL above is https.
    expect(opts.secureCookie).toBe(true)
  })

  describe('sessionSecret strength', () => {
    it('throws when sessionSecret is shorter than 32 characters', () => {
      expect(() =>
        new OIDCAuthenticationOptionsBuilder()
          .clientID('id')
          .clientSecret('s')
          .sessionSecret('s'.repeat(31))
          .callbackURL('https://x.com/cb')
          .discoveryURL('https://x.com')
          .issuer('https://x.com')
          .build(SCHEME),
      ).toThrow('sessionSecret must be at least 32 characters')
    })

    it('accepts a sessionSecret of exactly 32 characters', () => {
      const opts = new OIDCAuthenticationOptionsBuilder()
        .clientID('id')
        .clientSecret('s')
        .sessionSecret('s'.repeat(32))
        .callbackURL('https://x.com/cb')
        .discoveryURL('https://x.com')
        .issuer('https://x.com')
        .build(SCHEME)
      expect(opts.sessionSecret).toHaveLength(32)
    })
  })

  describe('secureCookie default', () => {
    it('defaults to true for an https callbackURL', () => {
      expect(minimal().build(SCHEME).secureCookie).toBe(true)
    })

    it('defaults to false for an http callbackURL (local development)', () => {
      const opts = minimal().callbackURL('http://localhost:3000/auth/callback').build(SCHEME)
      expect(opts.secureCookie).toBe(false)
    })

    it('honours an explicit override over the derived default', () => {
      expect(minimal().secureCookie(false).build(SCHEME).secureCookie).toBe(false)
      const forced = minimal().callbackURL('http://localhost:3000/auth/callback').secureCookie(true).build(SCHEME)
      expect(forced.secureCookie).toBe(true)
    })

    it('throws when callbackURL is not a valid URL', () => {
      expect(() => minimal().callbackURL('/auth/callback').build(SCHEME)).toThrow('is not a valid URL')
    })
  })

  describe('__Host- cookie prefix', () => {
    it('uses __Host- names when the cookie is secure', () => {
      const opts = minimal().build(SCHEME)
      expect(opts.sessionCookieName).toBe('__Host-oidc_OIDC_session')
      expect(opts.stateCookieName).toBe('__Host-oidc_OIDC_state')
    })

    it('falls back to unprefixed names over http, where __Host- is illegal', () => {
      const opts = minimal().callbackURL('http://localhost:3000/cb').build(SCHEME)
      expect(opts.sessionCookieName).toBe('__oidc_OIDC_session')
      expect(opts.stateCookieName).toBe('__oidc_OIDC_state')
    })

    it('honours explicit cookie names', () => {
      const opts = minimal().sessionCookieName('sess').stateCookieName('st').build(SCHEME)
      expect(opts.sessionCookieName).toBe('sess')
      expect(opts.stateCookieName).toBe('st')
    })

    // `__Host-` refuses a Domain, so a cookie given one keeps the Secure guarantee under `__Secure-` instead.
    it('uses __Secure- names when the cookies are given a domain', () => {
      const opts = minimal().cookieDomain('example.com').build(SCHEME)
      expect(opts.sessionCookieName).toBe('__Secure-oidc_OIDC_session')
      expect(opts.stateCookieName).toBe('__Secure-oidc_OIDC_state')
    })
  })

  // A cookie a browser would drop fails as the application starts, not as a sign-in that never sticks.
  describe('cookies refused at start-up', () => {
    it.each<[string, (o: OIDCAuthenticationOptionsBuilder) => OIDCAuthenticationOptionsBuilder, string]>([
      [
        'an explicit "__Host-" name without Secure',
        o => o.secureCookie(false).sessionCookieName('__Host-sess'),
        'sessionCookieName "__Host-sess": a "__Host-" cookie needs Secure',
      ],
      [
        'an explicit "__Host-" name with a domain',
        o => o.sessionCookieName('__Host-sess').cookieDomain('example.com'),
        'sessionCookieName "__Host-sess": a "__Host-" cookie needs',
      ],
      [
        'a state name a header cannot carry',
        o => o.stateCookieName('my state'),
        'stateCookieName "my state": its name may hold only',
      ],
      [
        'partitioned cookies without Secure',
        o => o.secureCookie(false).cookiePartitioned(),
        'sessionCookieName "__oidc_OIDC_session": Partitioned needs Secure',
      ],
      [
        'a domain a header cannot carry',
        o => o.cookieDomain('bad domain'),
        'sessionCookieName "__Secure-oidc_OIDC_session": its Domain is not a valid domain name',
      ],
      [
        'a session under one second',
        o => o.sessionCookieTTL(500 * Millisecond),
        'sessionCookieTTL must be a finite Duration of at least 1s, got "500ms"',
      ],
    ])('%s', (_what, configure, message) => {
      expect(() => configure(minimal()).build(SCHEME)).toThrow(`Cannot configure OIDC: ${message}`)
    })
  })

  describe('httpTimeout', () => {
    it.each([
      [0, '0s'],
      [MAX_TIMER_DELAY + 1, '24d20h31m23.648s'],
    ])('refuses %s ms, which a timer cannot wait', (timeout, printed) => {
      const build = () => minimal().httpTimeout(timeout).build(SCHEME)

      expect(build).toThrow(ErrOIDCConfiguration)
      expect(build).toThrow(
        `Cannot configure OIDC: httpTimeout must be a duration above 0 and at most "24d20h31m23.647s", got "${printed}"`,
      )
    })

    it('accepts the longest delay a timer can wait', () => {
      expect(minimal().httpTimeout(MAX_TIMER_DELAY).build(SCHEME).httpTimeout).toBe(MAX_TIMER_DELAY)
    })
  })

  describe('a list of session secrets', () => {
    it('takes one, the first sealing', () => {
      const secrets = ['session-secret-at-least-32-chars!!', 'an-older-session-secret-of-32-chars']
      expect(minimal().sessionSecret(secrets).build(SCHEME).sessionSecret).toEqual(secrets)
    })

    it.each<[string, string[], string]>([
      [
        'a short entry by its position',
        ['session-secret-at-least-32-chars!!', 'short'],
        'sessionSecret 1 of the list must be at least 32 characters',
      ],
      ['an empty list', [], 'the list of sessionSecret is empty'],
    ])('refuses %s', (_what, secrets, message) => {
      expect(() => minimal().sessionSecret(secrets).build(SCHEME)).toThrow(`Cannot configure OIDC: ${message}`)
    })
  })

  describe('endpoint TLS enforcement', () => {
    it('rejects a plain http issuer', () => {
      expect(() =>
        new OIDCAuthenticationOptionsBuilder()
          .clientID('id')
          .clientSecret('s')
          .sessionSecret('s'.repeat(32))
          .callbackURL('https://x.com/cb')
          .authorizationEndpoint('http://x.com/auth')
          .tokenEndpoint('https://x.com/token')
          .jwksURI('https://x.com/jwks')
          .issuer('https://x.com')
          .build(SCHEME),
      ).toThrow('must use https')
    })

    it('allows http on loopback for local development', () => {
      const opts = new OIDCAuthenticationOptionsBuilder()
        .clientID('id')
        .clientSecret('s')
        .sessionSecret('s'.repeat(32))
        .callbackURL('http://localhost:3000/cb')
        .authorizationEndpoint('http://localhost:8080/auth')
        .tokenEndpoint('http://localhost:8080/token')
        .jwksURI('http://localhost:8080/jwks')
        .issuer('http://localhost:8080')
        .build(SCHEME)
      expect(opts.issuer).toBe('http://localhost:8080')
    })
  })

  describe('defaultRedirectPath', () => {
    it('rejects a protocol-relative path', () => {
      expect(() => minimal().defaultRedirectPath('//evil.com').build(SCHEME)).toThrow(
        'must be a same-site absolute path',
      )
    })

    it('rejects an absolute off-site URL', () => {
      expect(() => minimal().defaultRedirectPath('https://evil.com').build(SCHEME)).toThrow(
        'must be a same-site absolute path',
      )
    })

    it('accepts a same-site absolute path', () => {
      expect(minimal().defaultRedirectPath('/home').build(SCHEME).defaultRedirectPath).toBe('/home')
    })

    // Written as the application sees it, the path gets the base path in front already, so `~/` means nothing here.
    // Taken as it is, it would reach the browser as a relative URL.
    it('rejects a path written with "~/"', () => {
      expect(() => minimal().defaultRedirectPath('~/home').build(SCHEME)).toThrow('must be a same-site absolute path')
    })

    // Regression, found by options.prop.test.ts. The URL parser strips tab/LF/CR before
    // resolving, so these clear a naive prefix check and then resolve to //evil.com.
    it.each(['/\t/evil.com', '/\n/evil.com', '/\r/evil.com'])(
      'rejects a control character smuggling a protocol-relative prefix (%j)',
      path => {
        expect(() => minimal().defaultRedirectPath(path).build(SCHEME)).toThrow('must be a same-site absolute path')
      },
    )
  })

  describe('openid scope', () => {
    it('re-adds openid when the caller replaces the default scopes', () => {
      const opts = minimal().scopes('profile', 'email').build(SCHEME)
      expect(opts.scopes).toEqual(['openid', 'profile', 'email'])
    })

    it('does not duplicate openid when already present', () => {
      const opts = minimal().scopes('openid', 'groups').build(SCHEME)
      expect(opts.scopes).toEqual(['openid', 'groups'])
    })
  })
})
