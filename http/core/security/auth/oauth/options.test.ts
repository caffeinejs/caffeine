import { MAX_TIMER_DELAY } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { ErrOAuthConfiguration } from '../internal/remote/errors.js'
import { OAuth2AuthenticationOptionsBuilder } from './options.js'

const SCHEME = 'Provider'

function minimal(): OAuth2AuthenticationOptionsBuilder {
  return new OAuth2AuthenticationOptionsBuilder()
    .clientID('cid')
    .clientSecret('csecret')
    .sessionSecret('oauth2-test-secret-at-least-32-chars!!')
    .callbackURL('https://app.example.com/auth/provider')
    .authorizationEndpoint('https://provider.example.com/authorize')
    .tokenEndpoint('https://provider.example.com/token')
    .userInfoEndpoint('https://provider.example.com/me')
}

describe('OAuth2AuthenticationOptionsBuilder.build(SCHEME)', () => {
  // The browser lands here after signing in, so a path that leaves the origin is an open redirect. One written with
  // `~/` stays on it but means nothing here: the base path goes in front already, and taken as it is, it would
  // reach the browser as a relative URL.
  describe('defaultRedirectPath', () => {
    it.each(['//evil.example', 'https://evil.example/home', '~/home'])('rejects %s', path => {
      expect(() => minimal().defaultRedirectPath(path).build(SCHEME)).toThrow('must be a same-site absolute path')
    })

    it('accepts a same-site absolute path, and defaults to the root', () => {
      expect(minimal().defaultRedirectPath('/home').build(SCHEME).defaultRedirectPath).toBe('/home')
      expect(minimal().build(SCHEME).defaultRedirectPath).toBe('/')
    })
  })

  // Below the floor, the key the state cookie is sealed with can be brute-forced.
  describe('sessionSecret', () => {
    it('takes a list, the first sealing', () => {
      const secrets = ['oauth2-test-secret-at-least-32-chars!!', 'an-older-oauth2-secret-of-32-chars!!']
      expect(minimal().sessionSecret(secrets).build(SCHEME).sessionSecret).toEqual(secrets)
    })

    it.each<[string, string | string[], string]>([
      ['a short secret', 's'.repeat(31), 'sessionSecret must be at least 32 characters'],
      [
        'a short entry of a list by its position',
        ['oauth2-test-secret-at-least-32-chars!!', 'short'],
        'sessionSecret 1 of the list must be at least 32 characters',
      ],
      ['an empty list', [], 'the list of sessionSecret is empty'],
    ])('refuses %s', (_what, secret, message) => {
      expect(() => minimal().sessionSecret(secret).build(SCHEME)).toThrow(`Cannot configure OAuth2: ${message}`)
    })
  })

  describe('httpTimeout', () => {
    it.each([
      [0, '0s'],
      [MAX_TIMER_DELAY + 1, '24d20h31m23.648s'],
    ])('refuses %s ms, which a timer cannot wait', (timeout, printed) => {
      const build = () => minimal().httpTimeout(timeout).build(SCHEME)

      expect(build).toThrow(ErrOAuthConfiguration)
      expect(build).toThrow(
        `Cannot configure OAuth2: httpTimeout must be a duration above 0 and at most "24d20h31m23.647s", got "${printed}"`,
      )
    })

    it('accepts the longest delay a timer can wait', () => {
      expect(minimal().httpTimeout(MAX_TIMER_DELAY).build(SCHEME).httpTimeout).toBe(MAX_TIMER_DELAY)
    })
  })

  describe('cookies', () => {
    it('scopes them as configured', () => {
      const opts = minimal().cookieDomain('example.com').cookiePartitioned().cookiePriority('high').build(SCHEME)

      expect(opts).toMatchObject({ cookieDomain: 'example.com', cookiePartitioned: true, cookiePriority: 'high' })
    })

    // `__Host-` refuses a Domain, so a cookie given one keeps the Secure guarantee under `__Secure-` instead.
    it('names the state cookie "__Secure-" rather than "__Host-" when it is given a domain', () => {
      expect(minimal().build(SCHEME).stateCookieName).toBe('__Host-oauth2_Provider_state')
      expect(minimal().cookieDomain('example.com').build(SCHEME).stateCookieName).toBe('__Secure-oauth2_Provider_state')
    })

    // A cookie a browser would drop fails as the application starts, not as a sign-in that never sticks.
    it.each<[string, (o: OAuth2AuthenticationOptionsBuilder) => OAuth2AuthenticationOptionsBuilder]>([
      ['an explicit "__Host-" name with a domain', o => o.stateCookieName('__Host-state').cookieDomain('example.com')],
      ['partitioned cookies without Secure', o => o.secureCookie(false).cookiePartitioned()],
      ['a domain a header cannot carry', o => o.cookieDomain('bad domain')],
    ])('refuses %s', (_what, configure) => {
      expect(() => configure(minimal()).build(SCHEME)).toThrow(ErrOAuthConfiguration)
    })
  })

  describe('signing in', () => {
    it('defaults saveTokens to false and leaves signInScheme unset', () => {
      const opts = minimal().build(SCHEME)

      expect(opts.saveTokens).toBe(false)
      expect(opts.signInScheme).toBeUndefined()
    })

    it('takes the sign-in scheme and saveTokens as configured', () => {
      const opts = minimal().signInScheme('Cookie').saveTokens().build(SCHEME)

      expect(opts.saveTokens).toBe(true)
      expect(opts.signInScheme).toBe('Cookie')
    })

    // Signing in the application's own user needs a user provider that can find them: never on by default.
    it("signs in the provider's user unless localUsers is turned on", () => {
      expect(minimal().build(SCHEME).localUsers).toBe(false)
      expect(minimal().localUsers().build(SCHEME).localUsers).toBe(true)
      expect(minimal().localUsers(false).build(SCHEME).localUsers).toBe(false)
    })
  })
})
