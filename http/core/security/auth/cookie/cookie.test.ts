import { Day, Hour, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { describe, it, expect, vi } from 'vitest'

import type { IContext } from '../../../../context.js'
import { Claim, Identity, Principal } from '../../index.js'
import { ErrAuthConfiguration } from '../errors.js'
import { nowSeconds } from '../internal/series_token.js'
import { type AuthenticationProperties, AuthenticationTicket } from '../ticket.js'
import { openSession, sealSession } from './_session_cookie.js'
import { CookieAuthenticationHandler } from './cookie.js'
import { CookieAuthenticationOptionsBuilder } from './cookie_options.js'
import type { CookieSession } from './cookie_session_store.js'

const SECRET = 'session-secret-that-is-at-least-32-bytes!'

// A cookie is cleared with the attributes it was set with: a browser refuses a `__Host-` or `__Secure-` cookie
// that arrives without `Secure`, the clearing one included. `signed: false` holds against a server-wide
// `parseOptions({ signed: true })`, since the sealed session is read back unsigned.
const CLEARED_WITH = { httpOnly: true, secure: true, sameSite: 'lax', path: '/', signed: false }
const EIGHT_HOURS = 8 * Hour
const THIRTY_DAYS = 30 * Day

function makeHandler(configure: (o: CookieAuthenticationOptionsBuilder) => void = () => {}) {
  const b = new CookieAuthenticationOptionsBuilder().sessionSecret(SECRET)
  configure(b)
  return new CookieAuthenticationHandler('Cookie', b.build())
}

/** A context whose headers say "browser navigation" — the case a `loginPath` redirect is meant for. */
function makeNavCtx(url?: string, basePath = '') {
  return makeCtx(undefined, url, { 'sec-fetch-mode': 'navigate' }, basePath)
}

function makeCtx(cookieValue?: string, url?: string, headers: Record<string, string> = {}, basePath = '') {
  const setCookie = vi.fn().mockReturnThis()
  const deleteCookie = vi.fn().mockReturnThis()
  const header = vi.fn().mockReturnThis()
  const status = vi.fn().mockReturnThis()
  const body = vi.fn().mockReturnThis()
  const ctx = {
    req: {
      url,
      basePath,
      cookie: (name: string) => (name === 'caf.session' ? cookieValue : undefined),
      header: (name: string) => headers[name],
    },
    cookie: setCookie,
    deleteCookie,
    status,
    header,
    body,
  } as unknown as IContext
  return { ctx, setCookie, deleteCookie, status, header, body }
}

function principal(): Principal {
  return new Principal(
    true,
    new Identity('Cookie', true, [new Claim('sub', 'u1', ''), new Claim('roles', 'admin', '')]),
  )
}

async function sealedFor(
  rememberMe: boolean,
  properties: AuthenticationProperties = {},
): Promise<{ value: string; opts: Record<string, unknown> }> {
  const handler = makeHandler()
  const { ctx, setCookie } = makeCtx()
  await handler.persist(
    ctx,
    new AuthenticationTicket(principal(), 'Cookie', { ...properties, isPersistent: rememberMe }),
  )
  const [, value, opts] = setCookie.mock.calls[0] as [string, string, Record<string, unknown>]
  return { value, opts }
}

describe('CookieAuthenticationHandler', () => {
  describe('authenticate()', () => {
    it('returns none when no session cookie is present', async () => {
      const { ctx } = makeCtx(undefined)
      const result = await makeHandler().authenticate(ctx)
      expect(result.succeeded).toBe(false)
      expect(result.error).toBeUndefined()
    })

    it('rebuilds the principal from a valid cookie', async () => {
      const { value } = await sealedFor(false)
      const { ctx } = makeCtx(value)
      const result = await makeHandler().authenticate(ctx)

      expect(result.succeeded).toBe(true)
      expect(result.ticket!.principal.findFirst('sub')?.value).toBe('u1')
      expect(result.ticket!.principal.isInRole('admin')).toBe(true)
    })

    // A cookie was presented and it did not open: a failure, not an absent credential. It is cleared, since it
    // will never open, and the application is told.
    it('fails on a tampered cookie, clears it, and reports it', async () => {
      const { value } = await sealedFor(false)
      const { ctx, deleteCookie } = makeCtx(`${value.slice(0, -3)}xyz`)
      const onFail = vi.fn()
      const options = new CookieAuthenticationOptionsBuilder().sessionSecret(SECRET).onFail(onFail).build()

      const result = await new CookieAuthenticationHandler('Cookie', options).authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
      expect(onFail).toHaveBeenCalledWith(ctx, result.error)
      expect(deleteCookie).toHaveBeenCalledWith('caf.session', CLEARED_WITH)
    })

    // The application could not say whether the session still stands. That is its failure to surface, not a reason
    // to treat a good cookie as a forged one and sign the user out without a word.
    it('lets an error thrown by validatePrincipal through, and leaves the cookie alone', async () => {
      const { value } = await sealedFor(false)
      const { ctx, deleteCookie } = makeCtx(value)
      const options = new CookieAuthenticationOptionsBuilder()
        .sessionSecret(SECRET)
        .validatePrincipal(() => Promise.reject(new Error('the user store is unreachable')))
        .build()

      await expect(new CookieAuthenticationHandler('Cookie', options).authenticate(ctx)).rejects.toThrow(
        'the user store is unreachable',
      )
      expect(deleteCookie).not.toHaveBeenCalled()
    })

    // Sealed before the session recorded its identity types and issuing scheme: it can never be restored as signed in.
    it('treats a session sealed without an identity type as unreadable: fails, clears it, and reports it', async () => {
      const legacy = await sealSession(
        {
          scheme: 'Cookie',
          claims: [{ type: 'sub', value: 'u1', issuer: '' }],
          roleClaimType: 'roles',
          persistent: false,
        },
        SECRET,
        'Cookie',
        nowSeconds() + (1 * Hour) / Second,
      )
      const { ctx, deleteCookie } = makeCtx(legacy)
      const onFail = vi.fn()

      const result = await makeHandler(o => o.onFail(onFail)).authenticate(ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
      expect(onFail).toHaveBeenCalledOnce()
      expect(onFail.mock.calls[0]![1]).toBe(result.error)
      expect(deleteCookie).toHaveBeenCalledWith('caf.session', CLEARED_WITH)
    })
  })

  // The cookie restores the principal as the sign-in built it, not as this scheme would have built it.
  describe('what a session restores', () => {
    async function restored(ticket: AuthenticationTicket) {
      const { ctx, setCookie } = makeCtx()
      await makeHandler().persist(ctx, ticket)

      const result = await makeHandler().authenticate(makeCtx(setCookie.mock.calls[0]![1] as string).ctx)
      return result.ticket!
    }

    it('restores the identity type and role claim type it persisted', async () => {
      const signedIn = new Principal(
        true,
        new Identity('Credentials', true, [new Claim('sub', 'u1', ''), new Claim('groups', 'admin', '')], 'groups'),
      )

      const ticket = await restored(new AuthenticationTicket(signedIn, 'Cookie'))

      expect(ticket.principal.identities.map(i => [i.authenticationType, i.roleClaimType])).toEqual([
        ['Credentials', 'groups'],
      ])
      // The scheme's own role claim type is `roles`: reading roles from `groups` is what the persisted one says.
      expect(ticket.principal.isInRole('admin')).toBe(true)
    })

    it('restores each identity with its own role claim type', async () => {
      const signedIn = new Principal(true, [
        new Identity('Google', true, [new Claim('sub', 'u1', ''), new Claim('groups', 'admin', '')], 'groups'),
        new Identity('Credentials', true, [new Claim('roles', 'editor', '')], 'roles'),
      ])

      const ticket = await restored(new AuthenticationTicket(signedIn, 'Cookie'))

      expect(ticket.principal.identities.map(i => [i.authenticationType, i.roleClaimType])).toEqual([
        ['Google', 'groups'],
        ['Credentials', 'roles'],
      ])
      expect(ticket.principal.isInRole('admin')).toBe(true)
      expect(ticket.principal.isInRole('editor')).toBe(true)
      expect(ticket.principal.identities[0]!.claims.map(c => c.value)).toEqual(['u1', 'admin'])
      expect(ticket.principal.identities[1]!.claims.map(c => c.value)).toEqual(['editor'])
    })

    // A principal that was not authenticated must not come back authenticated from the cookie.
    it('restores whether the principal was authenticated', async () => {
      const signedIn = new Principal(false, [new Identity('Google', false, [new Claim('sub', 'u1', '')], 'roles')])

      const ticket = await restored(new AuthenticationTicket(signedIn, 'Cookie'))

      expect(ticket.principal.authenticated).toBe(false)
    })

    // An identity that was not authenticated must not come back authenticated from the cookie.
    it('restores whether each identity was authenticated', async () => {
      const signedIn = new Principal(true, [
        new Identity('Google', true, [new Claim('sub', 'u1', '')], 'roles'),
        new Identity('Referral', false, [new Claim('campaign', 'spring', '')], 'roles'),
      ])

      const ticket = await restored(new AuthenticationTicket(signedIn, 'Cookie'))

      expect(ticket.principal.identities.map(i => i.authenticated)).toEqual([true, false])
    })

    it('records the scheme whose sign-in wrote the session', async () => {
      const ticket = await restored(new AuthenticationTicket(principal(), 'Google'))

      expect(ticket.scheme).toBe('Cookie')
      expect(ticket.properties?.issuingScheme).toBe('Google')
    })

    it('keeps the issuing scheme of a ticket persisted again', async () => {
      const ticket = await restored(new AuthenticationTicket(principal(), 'Cookie', { issuingScheme: 'Google' }))

      expect(ticket.properties?.issuingScheme).toBe('Google')
    })

    it('holds no provider tokens', async () => {
      const ticket = await restored(new AuthenticationTicket(principal(), 'Cookie'))

      expect(ticket.properties?.tokens).toBeUndefined()
    })

    // A session with no identity is malformed and fails closed, so a principal signed in without one would be signed
    // out on its next request.
    it('restores a principal signed in with no identity as one identity of this scheme, holding no claims', async () => {
      // Named apart from the scheme that issued the sign-in, so the identity is seen to be this scheme's.
      const handler = new CookieAuthenticationHandler(
        'AppSession',
        new CookieAuthenticationOptionsBuilder().sessionSecret(SECRET).roleClaimType('groups').build(),
      )
      const { ctx, setCookie } = makeCtx()
      await handler.persist(ctx, new AuthenticationTicket(new Principal(true, []), 'Google'))

      const result = await handler.authenticate(makeCtx(setCookie.mock.calls[0]![1] as string).ctx)

      expect(result.succeeded).toBe(true)
      expect(
        result.ticket!.principal.identities.map(i => [
          i.authenticationType,
          i.authenticated,
          i.roleClaimType,
          i.claims.length,
        ]),
      ).toEqual([['AppSession', true, 'groups', 0]])
    })
  })

  describe('persist() — provider tokens', () => {
    // A refresh token is the longest-lived credential there is, and the cookie is in the client's hands.
    it('refuses to write provider tokens into a cookie', async () => {
      const { ctx, setCookie } = makeCtx()
      const ticket = new AuthenticationTicket(principal(), 'Cookie', {
        tokens: { accessToken: 'access-token', refreshToken: 'refresh-token' },
      })

      await expect(makeHandler().persist(ctx, ticket)).rejects.toBeInstanceOf(ErrAuthConfiguration)
      expect(setCookie).not.toHaveBeenCalled()
    })
  })

  describe('persist() — remember-me', () => {
    it('sets a persistent cookie (maxAge = rememberMeMaxAge) when rememberMe is true', async () => {
      const { opts } = await sealedFor(true)
      expect(opts.maxAge).toBe(THIRTY_DAYS)
      expect(opts.httpOnly).toBe(true)
    })

    it('sets a session cookie (no maxAge) when rememberMe is falsy', async () => {
      const { opts } = await sealedFor(false)
      expect(opts.maxAge).toBeUndefined()
    })

    it('binds the sealed token exp to maxAge (session token expires after 8h default)', async () => {
      // A session cookie carries no maxAge but the token's exp still caps replay at `maxAge`.
      const { value } = await sealedFor(false)
      const { ctx } = makeCtx(value)
      expect((await makeHandler().authenticate(ctx)).succeeded).toBe(true)

      // `exp` counts seconds and `maxAge` is a Duration: eight hours sealed as written would be eight thousand.
      const left = (await openSession(value, SECRET, 'Cookie')).exp - Math.floor(Date.now() / 1000)
      expect(left).toBeGreaterThan(EIGHT_HOURS / Second - 5)
      expect(left).toBeLessThanOrEqual(EIGHT_HOURS / Second)
    })
  })

  describe('revoke()', () => {
    it('clears the session cookie', async () => {
      const { ctx, deleteCookie } = makeCtx()
      await makeHandler().revoke(ctx)
      expect(deleteCookie).toHaveBeenCalledWith('caf.session', CLEARED_WITH)
    })
  })

  describe('challenge()', () => {
    it('redirects a navigation to loginPath when configured', async () => {
      const { ctx, status, header } = makeNavCtx()
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)
      expect(status).toHaveBeenCalledWith(302)
      expect(header).toHaveBeenCalledWith('location', '/login')
    })

    it('carries the interrupted URL back as returnUrl', async () => {
      const { ctx, header } = makeNavCtx('/reports?year=2026')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)
      expect(header).toHaveBeenCalledWith('location', '/login?returnUrl=%2Freports%3Fyear%3D2026')
    })

    it('prefers an explicit redirectURI from the properties', async () => {
      const { ctx, header } = makeNavCtx('/reports')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx, { redirectURI: '/dashboard' })
      expect(header).toHaveBeenCalledWith('location', '/login?returnUrl=%2Fdashboard')
    })

    it('drops an off-origin redirectURI rather than echoing it', async () => {
      // This value lands in a Location header after sign-in, so an unvalidated one is an open redirect.
      const { ctx, header } = makeNavCtx()
      await makeHandler(o => o.loginPath('/login')).challenge(ctx, { redirectURI: '//evil.example/pwn' })
      expect(header).toHaveBeenCalledWith('location', '/login')
    })

    it('honours a custom returnURLParameter and an existing query string', async () => {
      const { ctx, header } = makeNavCtx('/reports')
      await makeHandler(o => o.loginPath('/login?mode=sso').returnURLParameter('next')).challenge(ctx)
      expect(header).toHaveBeenCalledWith('location', '/login?mode=sso&next=%2Freports')
    })

    // A `fetch` follows a 302 itself and resolves with the login page's HTML and a 200, so the caller
    // cannot tell it was unauthenticated. It gets a status it can act on, and the URL in the body.
    it('answers 401 with the login URL to a non-navigation caller', async () => {
      const { ctx, status, header, body } = makeCtx(undefined, '/reports', { 'sec-fetch-mode': 'cors' })
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)

      expect(status).toHaveBeenCalledWith(401)
      expect(body).toHaveBeenCalledWith({ error: 'authentication_required', loginURL: '/login?returnUrl=%2Freports' })
      expect(header).toHaveBeenCalledWith('access-control-expose-headers', 'location')
    })

    // Fetch Metadata says "not a navigation" and must win over the Accept header. htmx sends exactly this
    // pair, and redirecting it produced the opaque failure the negotiation exists to avoid.
    it('does not redirect an htmx-style fragment request that also accepts HTML', async () => {
      const { ctx, status } = makeCtx(undefined, '/reports', {
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
        accept: 'text/html',
      })
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)

      expect(status).toHaveBeenCalledWith(401)
      expect(status).not.toHaveBeenCalledWith(302)
    })

    // Browsers omit Fetch Metadata outside secure contexts, so plain-http development relies on Accept.
    it('falls back to Accept when Fetch Metadata is absent', async () => {
      const { ctx, status } = makeCtx(undefined, '/reports', { accept: 'text/html,application/xhtml+xml' })
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)

      expect(status).toHaveBeenCalledWith(302)
    })

    it('challengeMode "redirect" redirects a caller that would otherwise get a 401', async () => {
      const { ctx, status } = makeCtx(undefined, '/reports', { 'sec-fetch-mode': 'cors' })
      await makeHandler(o => o.loginPath('/login').challengeMode('redirect')).challenge(ctx)

      expect(status).toHaveBeenCalledWith(302)
    })

    it('challengeMode "status" answers 401 even to a navigation', async () => {
      const { ctx, status } = makeNavCtx('/reports')
      await makeHandler(o => o.loginPath('/login').challengeMode('status')).challenge(ctx)

      expect(status).toHaveBeenCalledWith(401)
    })

    it('returns 401 when no loginPath is set', async () => {
      const { ctx, status } = makeCtx()
      await makeHandler().challenge(ctx)
      expect(status).toHaveBeenCalledWith(401)
    })

    it('delegates to onChallenge when provided', async () => {
      const onChallenge = vi.fn()
      const { ctx, status } = makeCtx()
      await makeHandler(o => o.loginPath('/login').onChallenge(onChallenge)).challenge(ctx)
      expect(onChallenge).toHaveBeenCalledWith(ctx, '/login')
      expect(status).not.toHaveBeenCalled()
    })
  })

  describe('forbid()', () => {
    it('answers 403 by default', async () => {
      const { ctx, status } = makeCtx()
      await makeHandler().forbid(ctx)
      expect(status).toHaveBeenCalledWith(403)
    })

    // Not loginPath: the caller is already signed in, so sending them to log in again is a loop.
    it('redirects a navigation to accessDeniedPath when configured', async () => {
      const { ctx, status, header } = makeNavCtx()
      await makeHandler(o => o.loginPath('/login').accessDeniedPath('/denied')).forbid(ctx)
      expect(status).toHaveBeenCalledWith(302)
      expect(header).toHaveBeenCalledWith('location', '/denied')
    })

    // A page and an API on one scheme need different answers: redirecting a fetch would hand it a 200 and
    // the access-denied page's HTML instead of the status it has to act on.
    it('answers 403 to a caller that is not a navigation, even with accessDeniedPath configured', async () => {
      const { ctx, status, header } = makeCtx()
      await makeHandler(o => o.loginPath('/login').accessDeniedPath('/denied')).forbid(ctx)
      expect(status).toHaveBeenCalledWith(403)
      expect(header).not.toHaveBeenCalledWith('location', '/denied')
    })

    it('honours challengeMode over the request, as challenge does', async () => {
      const denied = (mode: 'redirect' | 'status') =>
        makeHandler(o => o.loginPath('/login').accessDeniedPath('/denied').challengeMode(mode))

      const forced = makeCtx()
      await denied('redirect').forbid(forced.ctx)
      expect(forced.status).toHaveBeenCalledWith(302)

      const refused = makeNavCtx()
      await denied('status').forbid(refused.ctx)
      expect(refused.status).toHaveBeenCalledWith(403)
    })
  })

  // The server took the application's base path off the request before routing, so the paths the application
  // declared are relative to it. The browser is sent to where they really are, and back to the URL it asked for.
  describe('under a base path', () => {
    it('sends a navigation to the login path under the base, returning to the URL the browser asked for', async () => {
      const { ctx, status, header } = makeNavCtx('/reports?year=2026', '/api')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)
      expect(status).toHaveBeenCalledWith(302)
      expect(header).toHaveBeenCalledWith('location', '/api/login?returnUrl=%2Fapi%2Freports%3Fyear%3D2026')
    })

    it('uses an explicit redirectURI as given, never adding the base twice', async () => {
      const { ctx, header } = makeNavCtx('/reports', '/api')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx, { redirectURI: '/api/dashboard' })
      expect(header).toHaveBeenCalledWith('location', '/api/login?returnUrl=%2Fapi%2Fdashboard')
    })

    it("keeps the login path's own query and a custom parameter name", async () => {
      const { ctx, header } = makeNavCtx('/reports', '/api')
      await makeHandler(o => o.loginPath('/login?mode=sso').returnURLParameter('next')).challenge(ctx)
      expect(header).toHaveBeenCalledWith('location', '/api/login?mode=sso&next=%2Fapi%2Freports')
    })

    it('answers a caller that is not a navigation with the login URL under the base', async () => {
      const { ctx, status, header, body } = makeCtx(undefined, '/reports', { 'sec-fetch-mode': 'cors' }, '/api')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)

      expect(status).toHaveBeenCalledWith(401)
      expect(header).toHaveBeenCalledWith('location', '/api/login?returnUrl=%2Fapi%2Freports')
      expect(body).toHaveBeenCalledWith({
        error: 'authentication_required',
        loginURL: '/api/login?returnUrl=%2Fapi%2Freports',
      })
    })

    it('leaves a login page on another origin as it was configured', async () => {
      const { ctx, header } = makeNavCtx('/reports', '/api')
      await makeHandler(o => o.loginPath('https://sso.example/login')).challenge(ctx)
      expect(header).toHaveBeenCalledWith('location', 'https://sso.example/login?returnUrl=%2Fapi%2Freports')
    })

    // `/api//evil.example/pwn` reaches a catch-all as `//evil.example/pwn`. Echoed bare, that is a
    // protocol-relative URL and an open redirect once the user signs in; with the base in front it is a path here.
    it('never turns a path the base came off into a protocol-relative return URL', async () => {
      const { ctx, header } = makeNavCtx('//evil.example/pwn', '/api')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)
      expect(header).toHaveBeenCalledWith('location', '/api/login?returnUrl=%2Fapi%2F%2Fevil.example%2Fpwn')
    })

    it('still drops a protocol-relative URL when there is no base to put in front of it', async () => {
      const { ctx, header } = makeNavCtx('//evil.example/pwn')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx)
      expect(header).toHaveBeenCalledWith('location', '/login')
    })

    it('sends a denied navigation to the access-denied path under the base', async () => {
      const { ctx, status, header } = makeNavCtx(undefined, '/api')
      await makeHandler(o => o.loginPath('/login').accessDeniedPath('/denied')).forbid(ctx)
      expect(status).toHaveBeenCalledWith(302)
      expect(header).toHaveBeenCalledWith('location', '/api/denied')
    })

    // An application naming where to come back to writes it as it writes its routes, and says so with `~/`.
    it('resolves a redirectURI written with "~/" against the base', async () => {
      const { ctx, header } = makeNavCtx('/reports', '/api')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx, { redirectURI: '~/dashboard' })
      expect(header).toHaveBeenCalledWith('location', '/api/login?returnUrl=%2Fapi%2Fdashboard')
    })

    it('resolves a redirectURI written with "~/" to the root when there is no base', async () => {
      const { ctx, header } = makeNavCtx('/reports')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx, { redirectURI: '~/dashboard' })
      expect(header).toHaveBeenCalledWith('location', '/login?returnUrl=%2Fdashboard')
    })

    it('drops a "~//" redirectURI rather than resolving it off the origin', async () => {
      const { ctx, header } = makeNavCtx('/reports')
      await makeHandler(o => o.loginPath('/login')).challenge(ctx, { redirectURI: '~//evil.example/pwn' })
      expect(header).toHaveBeenCalledWith('location', '/login')
    })

    // A configured path is written as the application sees it and gets the base in front already. Written with
    // `~/`, it would reach the browser as it is, which resolves it against whatever page it is on.
    it.each(['loginPath', 'accessDeniedPath'] as const)(
      'refuses a %s written with "~/", naming the path to write instead',
      option => {
        const configure = (o: CookieAuthenticationOptionsBuilder) => o[option]('~/signed-out')

        expect(() => makeHandler(configure)).toThrow(`${option} "~/signed-out"`)
        expect(() => makeHandler(configure)).toThrow('"/signed-out"')
      },
    )
  })

  // A hook standing in for the default answer may still send the browser where the default would have; it is handed
  // that URL rather than left to rebuild the base path and the return URL, and lose one of them.
  describe('hooks', () => {
    it('hands onChallenge the login URL under the base, return URL included', async () => {
      const onChallenge = vi.fn()
      const { ctx, status } = makeNavCtx('/reports', '/api')
      await makeHandler(o => o.loginPath('/login').onChallenge(onChallenge)).challenge(ctx)
      expect(onChallenge).toHaveBeenCalledWith(ctx, '/api/login?returnUrl=%2Fapi%2Freports')
      expect(status).not.toHaveBeenCalled()
    })

    it('hands onChallenge no URL when no loginPath is configured', async () => {
      const onChallenge = vi.fn()
      const { ctx } = makeNavCtx('/reports', '/api')
      await makeHandler(o => o.onChallenge(onChallenge)).challenge(ctx)
      expect(onChallenge).toHaveBeenCalledWith(ctx, undefined)
    })

    it('hands onForbid the access-denied URL under the base', async () => {
      const onForbid = vi.fn()
      const { ctx, status } = makeNavCtx(undefined, '/api')
      await makeHandler(o => o.accessDeniedPath('/denied').onForbid(onForbid)).forbid(ctx)
      expect(onForbid).toHaveBeenCalledWith(ctx, '/api/denied')
      expect(status).not.toHaveBeenCalled()
    })

    it('hands onForbid no URL when no accessDeniedPath is configured', async () => {
      const onForbid = vi.fn()
      const { ctx } = makeNavCtx(undefined, '/api')
      await makeHandler(o => o.onForbid(onForbid)).forbid(ctx)
      expect(onForbid).toHaveBeenCalledWith(ctx, undefined)
    })

    it('still runs a hook written to take the context alone', async () => {
      const seen: IContext[] = []
      const { ctx } = makeNavCtx('/reports', '/api')
      await makeHandler(o => o.loginPath('/login').onChallenge(c => void seen.push(c))).challenge(ctx)
      expect(seen).toEqual([ctx])
    })
  })

  // Applications sharing an origin under different bases — several behind one gateway — each write `caf.session`.
  // At `Path=/` they overwrite each other's; scoped to the base, each keeps its own.
  describe('cookie Path', () => {
    async function writtenPath(basePath: string, configure?: (o: CookieAuthenticationOptionsBuilder) => void) {
      const { ctx, setCookie } = makeCtx(undefined, '/x', {}, basePath)
      await makeHandler(configure).persist(ctx, new AuthenticationTicket(principal(), 'Cookie'))
      return (setCookie.mock.calls[0] as [string, string, Record<string, unknown>])[2].path
    }

    it('scopes the session cookie to the base the request came in under', async () => {
      expect(await writtenPath('/api')).toBe('/api')
    })

    it('writes it at "/" when there is no base', async () => {
      expect(await writtenPath('')).toBe('/')
    })

    it('keeps a configured path under a base', async () => {
      expect(await writtenPath('/api', o => o.path('/'))).toBe('/')
    })

    it('keeps a "__Host-" cookie at "/", the only path a browser accepts it at', async () => {
      expect(await writtenPath('/api', o => o.cookieName('__Host-sess'))).toBe('/')
    })

    // A browser matches the prefix whatever its case, and holds the cookie to it the same way.
    it('keeps a "__host-" cookie at "/" as well', async () => {
      expect(await writtenPath('/api', o => o.cookieName('__host-sess'))).toBe('/')
    })

    it('clears the session cookie at the path it set it at', async () => {
      const { ctx, deleteCookie } = makeCtx(undefined, '/x', {}, '/api')
      await makeHandler().revoke(ctx)
      expect(deleteCookie).toHaveBeenCalledWith('caf.session', { ...CLEARED_WITH, path: '/api' })
    })
  })

  describe('validatePrincipal()', () => {
    async function sealedSession(): Promise<string> {
      const { ctx, setCookie } = makeCtx()
      await makeHandler().persist(ctx, new AuthenticationTicket(principal(), 'Cookie'))
      return (setCookie.mock.calls[0] as [string, string])[1]
    }

    it('accepts the session when the hook returns a principal', async () => {
      const sealed = await sealedSession()
      const { ctx } = makeCtx(sealed)
      const handler = makeHandler(o => o.validatePrincipal((_c, p) => p))

      const result = await handler.authenticate(ctx)
      expect(result.succeeded).toBe(true)
    })

    // The sealed cookie is self-contained, so this is the only thing standing between a revoked account
    // and a session that stays valid for its full eight hours.
    it('rejects the session and clears the cookie when the hook returns null', async () => {
      const sealed = await sealedSession()
      const { ctx, deleteCookie } = makeCtx(sealed)
      const handler = makeHandler(o => o.validatePrincipal(() => null))

      const result = await handler.authenticate(ctx)
      expect(result.succeeded).toBe(false)
      expect(deleteCookie).toHaveBeenCalledWith('caf.session', CLEARED_WITH)
    })

    it('lets the hook swap in a refreshed principal', async () => {
      const sealed = await sealedSession()
      const { ctx } = makeCtx(sealed)
      const refreshed = new Principal(true, new Identity('Cookie', true, [new Claim('sub', 'u2', '')]))
      const handler = makeHandler(o => o.validatePrincipal(() => refreshed))

      const result = await handler.authenticate(ctx)
      expect(result.ticket!.principal.findFirst('sub')?.value).toBe('u2')
    })
  })

  // A1: an application-wide default must not reach a session cookie: `signed` would have it read back as false, and
  // a domain breaks a `__Host-` name outright. A4: what the scheme configures reaches both the write and the clear.
  describe('cookie attributes', () => {
    it('writes and clears its cookies with the domain, partitioning and priority it is given', async () => {
      const handler = makeHandler(o => o.domain('example.com').partitioned().priority('high'))
      const { ctx, setCookie, deleteCookie } = makeCtx()

      await handler.persist(ctx, new AuthenticationTicket(principal(), 'Cookie'))
      await handler.revoke(ctx)

      const attributes = { domain: 'example.com', partitioned: true, priority: 'high' }
      expect(setCookie.mock.calls[0]![2]).toMatchObject({ ...attributes, signed: false })
      expect(deleteCookie).toHaveBeenCalledWith('caf.session', { ...CLEARED_WITH, ...attributes })
    })

    // Every attribute is written, an unset one as `undefined`, which is what clears a server default.
    it('names every attribute it leaves unset', async () => {
      const { ctx, setCookie } = makeCtx()

      await makeHandler().persist(ctx, new AuthenticationTicket(principal(), 'Cookie'))

      expect(Object.keys(setCookie.mock.calls[0]![2] as object).sort()).toEqual([
        'domain',
        'expires',
        'httpOnly',
        'maxAge',
        'partitioned',
        'path',
        'priority',
        'sameSite',
        'secure',
        'signed',
      ])
    })
  })

  // A2: a cookie a browser would drop fails as the application starts, not as a sign-in that never sticks.
  describe('options refused at start-up', () => {
    it.each<[string, (o: CookieAuthenticationOptionsBuilder) => void, string]>([
      [
        'a "__Host-" name without Secure',
        o => o.cookieName('__Host-sess').secure(false),
        'cookieName "__Host-sess": a "__Host-" cookie needs Secure',
      ],
      [
        'a "__Host-" name under a path',
        o => o.cookieName('__Host-sess').path('/app'),
        'cookieName "__Host-sess": a "__Host-" cookie needs',
      ],
      [
        'a "__Host-" name with a domain',
        o => o.cookieName('__Host-sess').domain('example.com'),
        'a "__Host-" cookie needs',
      ],
      ['SameSite=None without Secure', o => o.sameSite('none').secure(false), 'SameSite=None needs Secure'],
      ['Partitioned without Secure', o => o.partitioned().secure(false), 'Partitioned needs Secure'],
      [
        'a name a header cannot carry',
        o => o.cookieName('my session'),
        'cookieName "my session": its name may hold only',
      ],
      [
        'a domain a header cannot carry',
        o => o.domain('bad domain'),
        'cookieName "caf.session": its Domain is not a valid domain name',
      ],
      ['a path a header cannot carry', o => o.path('/a;b'), 'cookieName "caf.session": its Path may hold only'],
      [
        'a remember-me name of the session cookie',
        o => o.rememberMe().rememberMeCookieName('caf.session'),
        'cookieName and rememberMeCookieName are both "caf.session"',
      ],
      [
        'a short secret in a rotation list',
        o => o.sessionSecret([SECRET, 'too-short']),
        'sessionSecret 1 of the list must be at least 32 characters',
      ],
      ['an empty list of secrets', o => o.sessionSecret([]), 'the list of sessionSecret is empty'],
      // A cookie's Max-Age counts whole seconds: under one, the session would end as it starts.
      [
        'a session under one second',
        o => o.maxAge(500 * Millisecond),
        'maxAge must be a finite Duration of at least 1s, got "500ms"',
      ],
      [
        'a remember-me under one second',
        o => o.rememberMe().rememberMeMaxAge(500 * Millisecond),
        'rememberMeMaxAge must be a finite Duration of at least 1s, got "500ms"',
      ],
      [
        'a remember-me limit under one second',
        o => o.rememberMe().rememberMeAbsoluteMaxAge(999 * Millisecond),
        'rememberMeAbsoluteMaxAge must be a finite Duration of at least 1s, got "999ms"',
      ],
    ])('%s', (_what, configure, message) => {
      const options = new CookieAuthenticationOptionsBuilder().sessionSecret(SECRET)
      configure(options)

      expect(() => options.build()).toThrow(
        expect.objectContaining({ name: 'ErrAuthConfiguration', message: expect.stringContaining(message) }),
      )
    })

    it('without a sessionSecret', () => {
      expect(() => new CookieAuthenticationOptionsBuilder().build()).toThrow(
        expect.objectContaining({
          name: 'ErrAuthConfiguration',
          message: 'Cannot build CookieAuthenticationOptions: sessionSecret is required',
        }),
      )
    })
  })

  // A3: the first secret seals and any opens, and a session an older one opened goes back out under the first, so the
  // older one can be dropped once the longest session has run out.
  describe('rotating sessionSecret', () => {
    const NEWER = 'a-newer-session-secret-of-32-characters-or-more'

    const rotated = (configure: (o: CookieAuthenticationOptionsBuilder) => void = () => {}) =>
      makeHandler(o => configure(o.sessionSecret([NEWER, SECRET])))

    it('seals a session an older secret opened with the first, keeping its expiry', async () => {
      const { value } = await sealedFor(false)
      const { ctx, setCookie } = makeCtx(value)

      expect((await rotated().authenticate(ctx)).succeeded).toBe(true)

      const [name, resealed, opts] = setCookie.mock.calls[0] as [string, string, Record<string, unknown>]
      expect(name).toBe('caf.session')
      expect(opts.maxAge).toBeUndefined()
      expect((await openSession(resealed, NEWER, 'Cookie')).exp).toBe((await openSession(value, SECRET, 'Cookie')).exp)
      await expect(openSession(resealed, SECRET, 'Cookie')).rejects.toThrow()
    })

    it('keeps the subject the issuing scheme knows the user by when it seals the session again', async () => {
      const { value } = await sealedFor(false, { issuingScheme: 'Google', loginSubject: 'g-1' })
      const { ctx, setCookie } = makeCtx(value)

      const result = await rotated().authenticate(ctx)

      expect(result.ticket!.properties?.loginSubject).toBe('g-1')
      const resealed = setCookie.mock.calls[0]![1] as string
      const opened = await openSession<{ loginSubject?: string }>(resealed, NEWER, 'Cookie')
      expect(opened.claims.loginSubject).toBe('g-1')
    })

    // Ten minutes on, `Date.now` still reads the second before the one `new Date()` reads: what was sealed is copied,
    // not recomputed.
    it('keeps its expiry to the second when the clock turns over a second as it is sealed again', async () => {
      const { value } = await sealedFor(false)
      const { ctx, setCookie } = makeCtx(value)
      const next = Math.ceil(Date.now() / 1000) * 1000 + 10 * Minute
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(next)
      const now = vi.spyOn(Date, 'now').mockReturnValue(next - 1)

      try {
        await rotated().authenticate(ctx)
      } finally {
        now.mockRestore()
        vi.useRealTimers()
      }

      const resealed = setCookie.mock.calls[0]![1] as string
      expect((await openSession(resealed, NEWER, 'Cookie')).exp).toBe((await openSession(value, SECRET, 'Cookie')).exp)
    })

    it('keeps a persistent session persistent, for the time it has left', async () => {
      const { value } = await sealedFor(true)
      const { ctx, setCookie } = makeCtx(value)

      await rotated().authenticate(ctx)

      const opts = setCookie.mock.calls[0]![2] as { maxAge: number }
      expect(opts.maxAge).toBeGreaterThan(THIRTY_DAYS - 5 * Second)
      expect(opts.maxAge).toBeLessThanOrEqual(THIRTY_DAYS)
    })

    it('leaves a session the first secret opened as it is', async () => {
      const { value } = await sealedFor(false)
      const { ctx, setCookie } = makeCtx(value)

      await makeHandler(o => o.sessionSecret([SECRET, NEWER])).authenticate(ctx)

      expect(setCookie).not.toHaveBeenCalled()
    })

    // A principal the hook swapped in stands for this request; the session it was opened from is what is resealed.
    it('seals again what was sealed, not a principal validatePrincipal swapped in', async () => {
      const { value } = await sealedFor(false)
      const { ctx, setCookie } = makeCtx(value)
      const swapped = new Principal(true, new Identity('Cookie', true, [new Claim('sub', 'someone-else', '')]))

      await rotated(o => o.validatePrincipal(() => swapped)).authenticate(ctx)

      const resealed = await openSession<CookieSession>(setCookie.mock.calls[0]![1] as string, NEWER, 'Cookie')
      expect(resealed.claims.identities.flatMap(i => i.claims.map(claim => claim.value))).toEqual(['u1', 'admin'])
    })

    // What the session says about who signed it in is not something the secret it was sealed under has a say in.
    it('keeps the issuing scheme and identity type across a secret rotation', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })

      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
        const signIn = makeCtx()
        const signedIn = new Principal(true, new Identity('Google', true, [new Claim('sub', 'u1', '')]))
        await makeHandler().persist(signIn.ctx, new AuthenticationTicket(signedIn, 'Google'))

        vi.setSystemTime(new Date('2026-01-01T01:00:00Z'))
        const renewing = makeCtx(signIn.setCookie.mock.calls[0]![1] as string)
        expect((await rotated().authenticate(renewing.ctx)).succeeded).toBe(true)

        const next = makeCtx(renewing.setCookie.mock.calls[0]![1] as string)
        const result = await makeHandler(o => o.sessionSecret(NEWER)).authenticate(next.ctx)

        expect(result.ticket!.properties?.issuingScheme).toBe('Google')
        expect(result.ticket!.principal.identities.map(i => i.authenticationType)).toEqual(['Google'])
      } finally {
        vi.useRealTimers()
      }
    })

    // Sealed in the current shape, without `persistent`. Its lifetime cannot tell it once `maxAge` may have changed,
    // and guessing wrong would keep a session cookie past the browser: it opens with the older secret until it expires.
    it('leaves a session sealed before its persistence was recorded as it is', async () => {
      const unrecorded = await sealSession(
        {
          authenticated: true,
          identities: [
            {
              authenticationType: 'Cookie',
              authenticated: true,
              roleClaimType: 'roles',
              claims: [{ type: 'sub', value: 'u1', issuer: '' }],
            },
          ],
          issuingScheme: 'Cookie',
        },
        SECRET,
        'Cookie',
        nowSeconds() + THIRTY_DAYS / Second,
      )
      const { ctx, setCookie } = makeCtx(unrecorded)

      expect((await rotated().authenticate(ctx)).succeeded).toBe(true)
      expect(setCookie).not.toHaveBeenCalled()
    })

    // The hook may take until the session runs out, which leaves no time to seal it again for.
    it('does not seal again a session that ran out while validatePrincipal decided', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })

      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
        const { value } = await sealedFor(false)
        const { ctx, setCookie } = makeCtx(value)

        const result = await rotated(o =>
          o.validatePrincipal((_ctx, opened) => {
            vi.setSystemTime(new Date('2026-01-01T08:00:00Z'))
            return opened
          }),
        ).authenticate(ctx)

        expect(result.succeeded).toBe(true)
        expect(setCookie).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
