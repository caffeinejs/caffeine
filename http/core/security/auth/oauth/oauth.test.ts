import { Hour, Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { IContext } from '../../../../context.js'
import { Claim, Identity, Principal } from '../../identity.js'
import { securityStampOf } from '../credentials/security_stamp.js'
import { type CredentialUser, UserProvider } from '../credentials/user_provider.js'
import { ErrAuthConfiguration } from '../errors.js'
import { ErrOAuthCallback } from '../internal/remote/errors.js'
import { decodeState, encodeState, type RemoteAuthenticationState } from '../internal/remote/state_store.js'
import { MemoryRememberMeTokenStore, wireSignIn } from '../sign_in.testkit.js'
import { AuthenticationTicket, type RemoteAuthenticationTokens } from '../ticket.js'
import { OAuth2AuthenticationHandler } from './oauth.js'
import { OAuth2AuthenticationOptionsBuilder, type OAuth2AuthenticationOptions } from './options.js'

const SESSION_SECRET = 'oauth2-test-secret-at-least-32-chars!!'
const SCHEME = 'Provider'
const PROVIDER = 'https://provider.example.com'
const STATE_COOKIE = '__oauth2_state'

function options(overrides: Partial<OAuth2AuthenticationOptions> = {}): OAuth2AuthenticationOptions {
  return {
    clientID: 'client id',
    clientSecret: 'secret/with+reserved:chars',
    sessionSecret: SESSION_SECRET,
    callbackURL: 'https://app.example.com/auth/provider',
    authorizationEndpoint: `${PROVIDER}/authorize`,
    tokenEndpoint: `${PROVIDER}/token`,
    userInfoEndpoint: `${PROVIDER}/me`,
    stateCookieName: STATE_COOKIE,
    ...overrides,
  }
}

const NAVIGATION: Record<string, string> = { 'sec-fetch-mode': 'navigate' }
const XHR: Record<string, string> = { accept: 'application/json' }

function makeCtx(
  overrides: Partial<{
    url: string
    basePath: string
    cookies: Record<string, string>
    query: Record<string, string>
    headers: Record<string, string>
    signal: AbortSignal
  }> = {},
) {
  const cookies = overrides.cookies ?? {}
  const query = overrides.query ?? {}
  const headers = overrides.headers ?? NAVIGATION
  const cookie = vi.fn().mockReturnThis()
  const deleteCookie = vi.fn().mockReturnThis()
  const redirect = vi.fn().mockReturnThis()
  const header = vi.fn().mockReturnThis()
  const body = vi.fn().mockReturnThis()

  const ctx = {
    req: {
      url: overrides.url ?? '/api/me',
      basePath: overrides.basePath ?? '',
      cookie: (name?: string) => (name === undefined ? cookies : cookies[name]),
      query: (key?: string) => (key === undefined ? query : query[key]),
      header: (name?: string) => (name === undefined ? headers : headers[name]),
    },
    signal: overrides.signal ?? new AbortController().signal,
    cookie,
    deleteCookie,
    redirect,
    header,
    body,
    status: vi.fn(() => ctx),
  } as unknown as IContext

  return { ctx, cookie, deleteCookie, redirect, header, body }
}

type Mocks = ReturnType<typeof makeCtx>

/** The state cookies a response set, as the browser would send them back. */
function cookiesSetBy({ cookie }: Mocks): Record<string, string> {
  return Object.fromEntries(
    (cookie.mock.calls as Array<[string, string]>)
      .filter(([name]) => name.startsWith(`${STATE_COOKIE}.`))
      .map(([name, value]) => [name, value]),
  )
}

function loginURL({ body, redirect }: Mocks): URL {
  const answered = body.mock.calls[0]?.[0] as { loginURL: string } | undefined
  return new URL(answered?.loginURL ?? (redirect.mock.calls[0] as [string])[0])
}

function sealed(state: Partial<RemoteAuthenticationState>): Promise<string> {
  return encodeState(
    {
      state: 'st',
      nonce: 'n',
      codeVerifier: 'cv',
      pkceMethod: 'S256',
      returnTo: '/api/me',
      scheme: SCHEME,
      issuer: PROVIDER,
      ...state,
    },
    SESSION_SECRET,
    SCHEME,
  )
}

describe('OAuth2AuthenticationHandler', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  // A signed-out page that polls an API is challenged on every poll. A state cookie per challenge, each good for
  // ten minutes, outgrows the request headers a server accepts, and then every request to the origin is refused,
  // the sign-in page included. So a flow starts when a browser navigates, and at no other time.
  describe('challenge() — when a sign-in starts', () => {
    it('starts nothing for a caller that cannot be redirected, and tells it where to send the browser', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())

      for (let poll = 0; poll < 50; poll++) {
        const mocks = makeCtx({ headers: XHR, url: '/api/me?x=1' })
        await handler.challenge(mocks.ctx)

        expect(mocks.cookie).not.toHaveBeenCalled()
        expect((mocks.body.mock.calls[0] as [{ loginURL: string }])[0].loginURL).toBe(
          `https://app.example.com/auth/provider/login?returnTo=${encodeURIComponent('/api/me?x=1')}`,
        )
      }
    })

    it('starts a flow of its own for every navigation, so two tabs can both sign in', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())

      const first = makeCtx({ headers: NAVIGATION })
      await handler.challenge(first.ctx)
      const second = makeCtx({ headers: NAVIGATION, cookies: cookiesSetBy(first) })
      await handler.challenge(second.ctx)

      expect(Object.keys(cookiesSetBy(second))).toHaveLength(1)
      expect(loginURL(second).searchParams.get('state')).not.toBe(loginURL(first).searchParams.get('state'))
    })

    // The backstop for tab after tab of navigations, each with a flow of its own.
    it('clears the flows nobody finished once a browser holds eight of them', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())

      const held: Record<string, string> = {}
      for (let tab = 0; tab < 8; tab++) {
        held[`${STATE_COOKIE}.tab${tab}`] = await sealed({ state: `tab${tab}` })
      }

      const seven = makeCtx({ cookies: Object.fromEntries(Object.entries(held).slice(0, 7)) })
      await handler.challenge(seven.ctx)
      expect(seven.deleteCookie).not.toHaveBeenCalled()

      const eight = makeCtx({ cookies: held })
      await handler.challenge(eight.ctx)

      expect((eight.deleteCookie.mock.calls as Array<[string]>).map(([name]) => name).toSorted()).toEqual(
        Object.keys(held).toSorted(),
      )
      expect(Object.keys(cookiesSetBy(eight))).toHaveLength(1)
    })

    // A sibling subdomain can plant a cookie under the prefix with a name no header can carry. It is not one of this
    // strategy's flows, and deleting it would refuse the response and with it every sign-in from that browser.
    it('leaves alone a cookie planted under the prefix that is not one of its flows', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())

      const held: Record<string, string> = { [`${STATE_COOKIE}.planté`]: 'x', [`${STATE_COOKIE}.a b`]: 'x' }
      for (let tab = 0; tab < 8; tab++) {
        held[`${STATE_COOKIE}.tab${tab}`] = await sealed({ state: `tab${tab}` })
      }

      const mocks = makeCtx({ cookies: held })
      await handler.challenge(mocks.ctx)

      const deleted = (mocks.deleteCookie.mock.calls as Array<[string]>).map(([name]) => name)
      expect(deleted.toSorted()).toEqual(Array.from({ length: 8 }, (_, tab) => `${STATE_COOKIE}.tab${tab}`).toSorted())
      expect(Object.keys(cookiesSetBy(mocks))).toHaveLength(1)
    })

    it('leaves the state cookies of another strategy alone', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())

      const others = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`__other_state.flow${i}`, 'x']))
      const mocks = makeCtx({ cookies: others })
      await handler.challenge(mocks.ctx)

      expect(mocks.deleteCookie).not.toHaveBeenCalled()
    })

    // A caller written in plain JavaScript can hand over anything as the destination. One that is not a path here
    // is dropped, as an unsafe one is, and the challenge still answers.
    it('drops a redirectURI that is not a string, telling a script where to sign in without it', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      const mocks = makeCtx({ headers: XHR })

      await handler.challenge(mocks.ctx, { redirectURI: 42 as unknown as string })

      expect(loginURL(mocks).toString()).toBe('https://app.example.com/auth/provider/login')
    })

    it('drops a redirectURI that is not a string, bringing a navigation back to the default path', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.endsWith('/token') ? { access_token: 'at' } : { id: 7 }),
        })),
      )

      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ defaultRedirectPath: '/home' }))
      wireSignIn(handler)
      const started = makeCtx({ headers: NAVIGATION })
      await handler.challenge(started.ctx, { redirectURI: 42 as unknown as string })

      const callback = makeCtx({
        cookies: cookiesSetBy(started),
        query: { code: 'c', state: loginURL(started).searchParams.get('state')! },
      })
      await handler.processCallback(callback.ctx)

      expect(callback.redirect).toHaveBeenCalledWith('/home', 302)
    })
  })

  describe('startSignIn() — the route a script sends the browser to', () => {
    it('starts a flow that comes back to where the query says, whoever is asking', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      const mocks = makeCtx({ headers: XHR, query: { returnTo: '/reports?tab=2' } })

      await handler.startSignIn(mocks.ctx)

      const [status] = (mocks.redirect.mock.calls[0] as [string, number]).slice(1)
      expect(status).toBe(302)
      expect(loginURL(mocks).origin).toBe(PROVIDER)

      const [name] = Object.keys(cookiesSetBy(mocks))
      expect(await decodeState(cookiesSetBy(mocks)[name], SESSION_SECRET, SCHEME)).toMatchObject({
        state: loginURL(mocks).searchParams.get('state'),
        returnTo: '/reports?tab=2',
      })
    })

    // The query string is anybody's to write, in a link mailed to the user for one.
    it.each([
      'https://evil.example/steal',
      '//evil.example/steal',
      '/\\evil.example',
      '~//evil.example/steal',
      undefined,
    ])('comes back to the default path when asked for %s', async returnTo => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ defaultRedirectPath: '/home' }))
      const mocks = makeCtx({ query: returnTo === undefined ? {} : { returnTo } })

      await handler.startSignIn(mocks.ctx)

      const [name] = Object.keys(cookiesSetBy(mocks))
      expect((await decodeState(cookiesSetBy(mocks)[name], SESSION_SECRET, SCHEME)).returnTo).toBe('/home')
    })

    // `defaultRedirectPath` is written as the application sees it; the browser is sent to where it really is.
    it('comes back to the default path under the base path when the query names nowhere safe', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ defaultRedirectPath: '/home' }))
      const mocks = makeCtx({ query: { returnTo: '//evil.example/steal' }, basePath: '/api' })

      await handler.startSignIn(mocks.ctx)

      const [name] = Object.keys(cookiesSetBy(mocks))
      expect((await decodeState(cookiesSetBy(mocks)[name], SESSION_SECRET, SCHEME)).returnTo).toBe('/api/home')
    })

    // A `returnTo` on the query is already a URL the browser sees, as the challenge that wrote it made it one.
    it('keeps a safe returnTo from the query as given, never adding the base twice', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ defaultRedirectPath: '/home' }))
      const mocks = makeCtx({ query: { returnTo: '/api/reports' }, basePath: '/api' })

      await handler.startSignIn(mocks.ctx)

      const [name] = Object.keys(cookiesSetBy(mocks))
      expect((await decodeState(cookiesSetBy(mocks)[name], SESSION_SECRET, SCHEME)).returnTo).toBe('/api/reports')
    })

    // A link written the way the application writes its own redirects says "under the base" with `~/`, as
    // `redirectURI` does. Any other path is already the URL the browser sees, and comes back as it was written.
    it.each([
      ['~/reports', '/api/reports'],
      ['/dashboard', '/dashboard'],
    ])('comes back to returnTo %s under the base path as %s', async (returnTo, expected) => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ defaultRedirectPath: '/home' }))
      const mocks = makeCtx({ query: { returnTo }, basePath: '/api' })

      await handler.startSignIn(mocks.ctx)

      const [name] = Object.keys(cookiesSetBy(mocks))
      expect((await decodeState(cookiesSetBy(mocks)[name], SESSION_SECRET, SCHEME)).returnTo).toBe(expected)
    })

    // A parameter given twice parses to an array, whatever the query's type says, and anyone can send one.
    it('comes back to the default path when returnTo is given twice', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ defaultRedirectPath: '/home' }))
      const mocks = makeCtx({ query: { returnTo: ['/a', '/b'] as unknown as string } })

      await handler.startSignIn(mocks.ctx)

      const [name] = Object.keys(cookiesSetBy(mocks))
      expect((await decodeState(cookiesSetBy(mocks)[name], SESSION_SECRET, SCHEME)).returnTo).toBe('/home')
    })

    it('completes through the callback', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.endsWith('/token') ? { access_token: 'at' } : { id: 7 }),
        })),
      )

      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      wireSignIn(handler)
      const started = makeCtx({ query: { returnTo: '/api/me' } })
      await handler.startSignIn(started.ctx)

      const callback = makeCtx({
        cookies: cookiesSetBy(started),
        query: { code: 'c', state: loginURL(started).searchParams.get('state')! },
      })
      await handler.processCallback(callback.ctx)

      expect(callback.redirect).toHaveBeenCalledWith('/api/me', 302)
    })

    it('takes the path it is told to, and refuses one that is not a path here or is the callback itself', () => {
      expect(new OAuth2AuthenticationHandler(SCHEME, options()).loginPath).toBe('/auth/provider/login')
      expect(new OAuth2AuthenticationHandler(SCHEME, options({ loginPath: '/sign-in' })).loginPath).toBe('/sign-in')
      // A declared path: a missing leading "/" is added.
      expect(new OAuth2AuthenticationHandler(SCHEME, options({ loginPath: 'login' })).loginPath).toBe('/login')

      for (const loginPath of ['https://evil.example/login', '//evil.example', '\\evil.example', '/auth/provider']) {
        expect(() => new OAuth2AuthenticationHandler(SCHEME, options({ loginPath }))).toThrow(/loginPath/)
      }
    })
  })

  describe('processCallback() — what the provider sends back', () => {
    // It arrives on a URL anyone can craft, and it is written to the log.
    it('does not repeat an error code outside the character set RFC 6749 gives it', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())

      for (const error of ['access_denied\n2026-09-20 ERROR forged entry', 'say "hi"', 'back\\slash', 'x'.repeat(65)]) {
        const { ctx } = makeCtx({ query: { error, state: 'st' } })

        const failure = (await handler.processCallback(ctx).catch((e: unknown) => e)) as Error
        expect(failure.message).toContain('provider returned "(malformed error code)"')
        expect(failure.message).not.toContain('forged')
      }
    })

    it('repeats a well-formed error code', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      const { ctx } = makeCtx({ query: { error: 'access_denied', state: 'st' } })

      await expect(handler.processCallback(ctx)).rejects.toThrow('provider returned "access_denied"')
    })

    // A flow that came back is over, whichever way it went. Its cookie is otherwise good for the rest of its ten
    // minutes, with a state that has now been seen in a URL.
    it('clears the state cookie when the provider refused', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      const { ctx, deleteCookie } = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { error: 'access_denied', state: 'st' },
      })

      await expect(handler.processCallback(ctx)).rejects.toThrow()

      expect(deleteCookie).toHaveBeenCalledWith(`${STATE_COOKIE}.st`, expect.objectContaining({ path: '/' }))
    })

    it('clears the state cookie when the code is missing', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      const { ctx, deleteCookie } = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { state: 'st' },
      })

      await expect(handler.processCallback(ctx)).rejects.toThrow('missing code parameter')

      expect(deleteCookie).toHaveBeenCalledWith(`${STATE_COOKIE}.st`, expect.objectContaining({ path: '/' }))
    })

    // The state names the cookie to clear, so one that could not have been minted here names none.
    it('clears nothing for a state it could not have minted', async () => {
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      const { ctx, deleteCookie } = makeCtx({ query: { code: 'c', state: '../../session' } })

      await expect(handler.processCallback(ctx)).rejects.toThrow('missing or malformed state parameter')

      expect(deleteCookie).not.toHaveBeenCalled()
    })
  })

  describe('token endpoint client authentication', () => {
    interface TokenRequest {
      headers: Record<string, string>
      body: URLSearchParams
    }

    function stubProvider(): TokenRequest[] {
      const requests: TokenRequest[] = []

      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.endsWith('/token')) {
            requests.push({ headers: init?.headers as Record<string, string>, body: init?.body as URLSearchParams })
            return { ok: true, status: 200, json: () => Promise.resolve({ access_token: 'at' }) }
          }
          return { ok: true, status: 200, json: () => Promise.resolve({ id: 'u1' }) }
        }),
      )

      return requests
    }

    async function signIn(handler: OAuth2AuthenticationHandler): Promise<void> {
      wireSignIn(handler)
      const { ctx } = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { code: 'c', state: 'st' },
      })
      await handler.processCallback(ctx)
    }

    it('sends the credentials in the body unless told otherwise', async () => {
      const requests = stubProvider()

      await signIn(new OAuth2AuthenticationHandler(SCHEME, options()))

      expect(requests[0].body.get('client_id')).toBe('client id')
      expect(requests[0].body.get('client_secret')).toBe('secret/with+reserved:chars')
      expect(requests[0].headers.Authorization).toBeUndefined()
    })

    // RFC 6749 §2.3.1: form-urlencoded first, then joined and base64-encoded. A secret holding a colon or a plus
    // reaches a strict server as another secret otherwise.
    it('sends them as HTTP Basic, and keeps the secret out of the body, for client_secret_basic', async () => {
      const requests = stubProvider()

      await signIn(new OAuth2AuthenticationHandler(SCHEME, options({ tokenEndpointAuthMethod: 'client_secret_basic' })))

      const credentials = Buffer.from(requests[0].headers.Authorization.replace('Basic ', ''), 'base64').toString()
      expect(credentials).toBe('client+id:secret%2Fwith%2Breserved%3Achars')
      expect(requests[0].body.has('client_secret')).toBe(false)
      expect(requests[0].body.has('client_id')).toBe(false)
    })

    it('does not let a configured token request header replace the credentials', async () => {
      const requests = stubProvider()

      await signIn(
        new OAuth2AuthenticationHandler(
          SCHEME,
          options({
            tokenEndpointAuthMethod: 'client_secret_basic',
            tokenRequestHeaders: { Authorization: 'Basic x' },
          }),
        ),
      )

      expect(requests[0].headers.Authorization).not.toBe('Basic x')
    })
  })

  describe('the tokens a sign-in hands on', () => {
    function stubProvider(token: Record<string, unknown>): void {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.endsWith('/token') ? { access_token: 'at', ...token } : { id: 'u1' }),
        })),
      )
    }

    async function tokensOf(overrides: Partial<OAuth2AuthenticationOptions> = {}) {
      const onTokenValidated = vi.fn()
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ ...overrides, onTokenValidated }))
      wireSignIn(handler)
      const { ctx } = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { code: 'c', state: 'st' },
      })
      await handler.processCallback(ctx)

      expect(onTokenValidated).toHaveBeenCalledOnce()
      return (onTokenValidated.mock.calls[0] as [IContext, unknown, RemoteAuthenticationTokens])[2]
    }

    // `expires_in` is in seconds on the wire; a hook that schedules a refresh reads a Duration.
    it('carries the lifetime of the access token as a Duration', async () => {
      stubProvider({ expires_in: 3600 })

      expect((await tokensOf()).expiresIn).toBe(1 * Hour)
    })

    it('carries no lifetime when the provider sends none', async () => {
      stubProvider({})

      expect((await tokensOf()).expiresIn).toBeUndefined()
    })

    // Each request's deadline takes whole milliseconds, and refuses a fraction.
    it('reaches the token and user info endpoints under a timeout that is not a whole number of milliseconds', async () => {
      stubProvider({})

      expect((await tokensOf({ httpTimeout: 5 * Second + 0.5 * Millisecond })).accessToken).toBe('at')
    })
  })

  describe('onTicketReceived of the public builder', () => {
    it('signs in the replacement ticket an asynchronous hook returns, and hands the hook the provider tokens', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.endsWith('/token') ? { access_token: 'the-access-token' } : { id: 'u1' }),
        })),
      )
      const replacement = new AuthenticationTicket(
        new Principal(true, new Identity('App', true, [new Claim('sub', 'app-user-1', 'app')])),
        'Cookie',
      )
      const received: RemoteAuthenticationTokens[] = []
      const built = new OAuth2AuthenticationOptionsBuilder()
        .clientID('client id')
        .clientSecret('secret')
        .sessionSecret(SESSION_SECRET)
        .callbackURL('https://app.example.com/auth/provider')
        .authorizationEndpoint(`${PROVIDER}/authorize`)
        .tokenEndpoint(`${PROVIDER}/token`)
        .userInfoEndpoint(`${PROVIDER}/me`)
        .subjectClaim('id')
        .stateCookieName(STATE_COOKIE)
        .onTicketReceived(async (_ctx, _ticket, tokens) => {
          received.push(tokens)
          return replacement
        })
        .build(SCHEME)
      const handler = new OAuth2AuthenticationHandler(SCHEME, built)
      const { service, cookie } = wireSignIn(handler)
      const callback = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { code: 'c', state: 'st' },
      })

      await handler.processCallback(callback.ctx)

      expect(received.map(tokens => tokens.accessToken)).toEqual(['the-access-token'])
      const session = (callback.cookie.mock.calls as Array<[string, string]>).find(
        ([name]) => name === cookie.options.cookieName,
      )!
      const result = await service.authenticate(makeCtx({ cookies: { [session[0]]: session[1] } }).ctx, 'Cookie')
      expect(result.ticket!.principal.findFirst('sub')?.value).toBe('app-user-1')
    })
  })

  describe('the subject claim', () => {
    // The subject is the key a user is recognized by: in a session, a remember-me series, a provider-login link. One
    // that cannot be written down exactly would let two provider accounts share it.
    it.each([
      ['a structured value', { id: { tenant: 't', user: 'u' } }],
      ['a number past the range JSON keeps exact', { id: Number.MAX_SAFE_INTEGER + 1 }],
      ['a fractional number', { id: 1.5 }],
    ])('refuses %s as the identifier, and signs nobody in', async (_name, userInfo) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.endsWith('/token') ? { access_token: 'at' } : userInfo),
        })),
      )
      const handler = new OAuth2AuthenticationHandler(SCHEME, options())
      const { cookie } = wireSignIn(handler)
      const callback = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { code: 'c', state: 'st' },
      })

      const failure = await handler.processCallback(callback.ctx).then(
        () => undefined,
        (e: unknown) => e,
      )

      expect(failure).toBeInstanceOf(ErrOAuthCallback)
      expect((callback.cookie.mock.calls as Array<[string]>).map(([name]) => name)).not.toContain(
        cookie.options.cookieName,
      )
    })

    // A provider that numbers its users. Every reader of `sub` takes a string: a refresh token's subject, a
    // remember-me series, `hasClaim('sub', '583231')`.
    it('is a string, as the ticket subject is, when the provider sends a number', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.endsWith('/token') ? { access_token: 'at' } : { id: 583231, followers: 12 }),
        })),
      )

      const handler = new OAuth2AuthenticationHandler(
        SCHEME,
        options({ claimActions: { map: { followers: 'followers' } } }),
      )
      const { service, cookie } = wireSignIn(handler)
      const callback = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { code: 'c', state: 'st' },
      })
      await handler.processCallback(callback.ctx)

      const session = (callback.cookie.mock.calls as Array<[string, string]>).find(
        ([name]) => name === cookie.options.cookieName,
      )!
      const result = await service.authenticate(makeCtx({ cookies: { [session[0]]: session[1] } }).ctx, 'Cookie')

      expect(result.ticket!.principal.findFirst('sub')?.value).toBe('583231')
      expect(result.ticket!.principal.hasClaim('sub', '583231')).toBe(true)
      // Only the identifier: a number that is a number stays one.
      expect(result.ticket!.principal.findFirst('followers')?.value).toBe(12)
    })
  })

  describe('localUsers', () => {
    const linked: CredentialUser = { id: 'app-7', securityStamp: 'stamp-7', claims: [new Claim('roles', 'admin', '')] }

    class Users extends UserProvider {
      linkedTo: string | null = 'u1'
      findByIdentifier = vi.fn(() => null)
      override findById = vi.fn((id: string) => (id === 'app-7' ? linked : null))
      override findByLogin = vi.fn((scheme: string, subject: string) =>
        scheme === SCHEME && subject === this.linkedTo ? linked : null,
      )
    }

    function stubProvider(): void {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve(
              url.endsWith('/token') ? { access_token: 'at' } : { id: 'u1', login: 'octo', security_stamp: 'forged' },
            ),
        })),
      )
    }

    async function callback(
      overrides: Partial<OAuth2AuthenticationOptions>,
      wire: Parameters<typeof wireSignIn>[1] = {},
    ) {
      stubProvider()
      const onTicketReceived = vi.fn(overrides.onTicketReceived)
      const onFail = vi.fn()
      const handler = new OAuth2AuthenticationHandler(
        SCHEME,
        options({
          claimActions: { map: { login: 'login', security_stamp: 'security_stamp' } },
          roleClaimType: 'groups',
          ...overrides,
          onTicketReceived,
          onFail,
        }),
      )
      const { service, cookie } = wireSignIn(handler, wire)
      const sent = makeCtx({
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { code: 'c', state: 'st' },
      })
      const failure = await handler.processCallback(sent.ctx).then(
        () => undefined,
        (e: unknown) => e,
      )
      const set = Object.fromEntries(sent.cookie.mock.calls as Array<[string, string]>)
      const session = async () => {
        const name = cookie.options.cookieName!
        return service.authenticate(makeCtx({ cookies: { [name]: set[name]! } }).ctx, 'Cookie')
      }

      return { failure, onFail, onTicketReceived, set, cookie, service, session }
    }

    // The application's own user, as password sign-in would give it: nothing the provider said about them.
    it('signs in the linked application user', async () => {
      const users = new Users()
      const { failure, onTicketReceived, session } = await callback({ localUsers: true }, { users })

      expect(failure).toBeUndefined()
      const { principal, properties } = (await session()).ticket!
      expect(principal.findFirst('sub')?.value).toBe('app-7')
      expect(principal.identities.map(i => i.authenticationType)).toEqual([SCHEME])
      expect(securityStampOf(principal)).toBe('stamp-7')
      // Its roles are read as password sign-in reads them, not with the strategy's `groups`.
      expect(principal.isInRole('admin')).toBe(true)
      expect(principal.findFirst('login')).toBeUndefined()
      expect(users.findByLogin).toHaveBeenCalledWith(SCHEME, 'u1')
      expect(onTicketReceived.mock.calls[0]![3]).toBe(linked)
      // Revocable by what the provider calls the user, though it signs in under the application's id.
      expect(properties?.loginSubject).toBe('u1')
    })

    // A provider cannot claim to have come from a user record: a field named like a stamp stays a claim.
    it("signs in the provider's user when none is linked, with no stamp whatever it sent", async () => {
      const users = new Users()
      users.linkedTo = null
      const { failure, onTicketReceived, session } = await callback({ localUsers: true }, { users })

      expect(failure).toBeUndefined()
      const { principal, properties } = (await session()).ticket!
      expect(principal.findFirst('sub')?.value).toBe('u1')
      expect(principal.findFirst('login')?.value).toBe('octo')
      expect(securityStampOf(principal)).toBeUndefined()
      expect(onTicketReceived.mock.calls[0]![3]).toBeNull()
      expect(properties?.loginSubject).toBe('u1')
    })

    it('looks no user up when off, and takes no stamp from the provider', async () => {
      const users = new Users()
      const { failure, onTicketReceived, session } = await callback({}, { users })

      expect(failure).toBeUndefined()
      expect(users.findByLogin).not.toHaveBeenCalled()
      expect(onTicketReceived.mock.calls[0]![3]).toBeUndefined()
      expect(securityStampOf((await session()).ticket!.principal)).toBeUndefined()
    })

    it('fails the callback when no user provider was given to the strategy', async () => {
      const { failure, onFail } = await callback({ localUsers: true })

      expect(failure).toBeInstanceOf(ErrAuthConfiguration)
      expect((failure as ErrAuthConfiguration).code).toBe('ERR_AUTH_CONFIGURATION')
      expect(onFail.mock.calls[0]![1]).toBe(failure)
    })

    describe('with durable remember-me', () => {
      const persistent = (_ctx: IContext, t: AuthenticationTicket) =>
        new AuthenticationTicket(t.principal, t.scheme, { isPersistent: true })

      it('remembers the linked user, and restores them from the remember-me cookie alone', async () => {
        const store = new MemoryRememberMeTokenStore()
        const { failure, set, cookie, service } = await callback(
          { localUsers: true, onTicketReceived: persistent },
          { users: new Users(), remember: store },
        )

        expect(failure).toBeUndefined()
        expect([...store.records.values()].map(r => [r.subject, r.securityStamp])).toEqual([['app-7', 'stamp-7']])
        const remember = cookie.options.rememberMeCookieName!
        const restored = await service.authenticate(makeCtx({ cookies: { [remember]: set[remember]! } }).ctx, 'Cookie')
        expect(restored.ticket!.principal.findFirst('sub')?.value).toBe('app-7')
      })

      // The provider's subject is no user id of the application: remembered by it, the browser could come back as
      // whichever local user shares it.
      it("refuses to remember the provider's user, and signs nobody in", async () => {
        const store = new MemoryRememberMeTokenStore()
        const users = new Users()
        users.linkedTo = null
        const { failure, onFail, set, cookie } = await callback(
          { localUsers: true, onTicketReceived: persistent },
          { users, remember: store },
        )

        expect(failure).toBeInstanceOf(ErrAuthConfiguration)
        expect((failure as ErrAuthConfiguration).code).toBe('ERR_AUTH_CONFIGURATION')
        expect(onFail.mock.calls[0]![1]).toBe(failure)
        expect(store.records.size).toBe(0)
        expect(set[cookie.options.cookieName!]).toBeUndefined()
        expect(set[cookie.options.rememberMeCookieName!]).toBeUndefined()
      })
    })
  })

  // The provider's answer arrives after the client has left: the sign-in stops there, not at `httpTimeout`.
  describe('the request signal', () => {
    const LEFT = new Error('client left')

    /** A provider whose `silent` endpoint answers only when the call is aborted. */
    function providerSilentAt(silent: 'token' | 'userinfo'): Promise<void> {
      let reached!: () => void
      const requested = new Promise<void>(resolve => (reached = resolve))

      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          const endpoint = url.endsWith('/token') ? 'token' : 'userinfo'
          if (endpoint === silent) {
            return new Promise<never>((_, reject) => {
              const signal = init!.signal!
              signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              reached()
            })
          }
          return {
            ok: true,
            status: 200,
            json: () => Promise.resolve(endpoint === 'token' ? { access_token: 'at' } : { id: 'u1' }),
          }
        }),
      )

      return requested
    }

    async function callbackMocks(request: AbortController) {
      return makeCtx({
        signal: request.signal,
        cookies: { [`${STATE_COOKIE}.st`]: await sealed({}) },
        query: { code: 'c', state: 'st' },
      })
    }

    async function callbackOf(request: AbortController) {
      return (await callbackMocks(request)).ctx
    }

    it.each(['token', 'userinfo'] as const)(
      'stops waiting for the %s endpoint once the client has left',
      async silent => {
        const requested = providerSilentAt(silent)
        const handler = new OAuth2AuthenticationHandler(SCHEME, options({ httpTimeout: 60 * Second }))
        const request = new AbortController()

        const outcome = expect(handler.processCallback(await callbackOf(request))).rejects.toThrow('client left')
        await requested
        request.abort(LEFT)

        await outcome
      },
    )

    it('stops reading the token answer once the client has left', async () => {
      let reached!: () => void
      const requested = new Promise<void>(resolve => (reached = resolve))
      // A real body errors with the call's reason when the call is aborted: this one does too.
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          const signal = init!.signal!
          return new Response(
            new ReadableStream({
              start(controller) {
                signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
                reached()
              },
            }),
            { status: 200 },
          )
        }),
      )
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ httpTimeout: 60 * Second }))
      const request = new AbortController()

      // Reported as an abort during the call itself is: the provider sent nothing wrong.
      const outcome = expect(handler.processCallback(await callbackOf(request))).rejects.toThrow(
        'token exchange failed: client left',
      )
      await requested
      request.abort(LEFT)

      await outcome
    })

    it('ends the token exchange at httpTimeout while the client waits', async () => {
      void providerSilentAt('token')
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ httpTimeout: 50 * Millisecond }))

      const failure = await handler.processCallback(await callbackOf(new AbortController())).then(
        () => undefined,
        (e: unknown) => e as Error,
      )

      const reason = (vi.mocked(fetch).mock.calls[0]![1] as RequestInit).signal!.reason as Error
      expect(reason.name).toBe('TimeoutError')
      expect(failure?.message).toBe(`Cannot process callback for "Provider": token exchange failed: ${reason.message}`)
    })

    it("hands the request's signal to enrichUserInfo, which aborts with the request", async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => ({
          ok: true,
          status: 200,
          json: () => Promise.resolve(url.endsWith('/token') ? { access_token: 'at' } : { id: 'u1' }),
        })),
      )
      let reached!: () => void
      const hookRan = new Promise<void>(resolve => (reached = resolve))
      let received: AbortSignal | undefined
      const enrichUserInfo = (
        userInfo: Record<string, unknown>,
        _tokens: RemoteAuthenticationTokens,
        signal: AbortSignal,
      ) =>
        new Promise<Record<string, unknown>>(resolve => {
          received = signal
          signal.addEventListener('abort', () => resolve(userInfo), { once: true })
          reached()
        })
      const handler = new OAuth2AuthenticationHandler(SCHEME, options({ enrichUserInfo }))
      const { cookie } = wireSignIn(handler)
      const request = new AbortController()

      const callback = await callbackMocks(request)
      const outcome = expect(handler.processCallback(callback.ctx)).rejects.toBe(LEFT)
      await hookRan
      expect(received).toBeInstanceOf(AbortSignal)
      expect(received!.aborted).toBe(false)

      request.abort(LEFT)

      expect(received!.aborted).toBe(true)
      expect(received!.reason).toBe(LEFT)
      await outcome

      expect((callback.cookie.mock.calls as Array<[string]>).map(([name]) => name)).not.toContain(
        cookie.options.cookieName,
      )
    })
  })
})
