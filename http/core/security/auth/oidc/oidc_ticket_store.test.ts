import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose'
import type { JWTVerifyGetKey, CryptoKey } from 'jose'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import type { IContext } from '../../../../context.js'
import { Claim, Identity, Principal } from '../../identity.js'
import type { CookieSessionStore, StoredCookieSession } from '../cookie/cookie_session_store.js'
import { ErrAuthSessionStoreUnavailable } from '../errors.js'
import { encodeState } from '../internal/remote/state_store.js'
import { unsealJWT } from '../internal/sealed_jwt.js'
import { SIGN_IN_SECRET, wireSignIn } from '../sign_in.testkit.js'
import { AuthenticationTicket } from '../ticket.js'
import { ErrOIDCConfiguration } from './errors.js'
import { OIDCAuthenticationHandler } from './oidc.js'
import type { OIDCAuthenticationOptions } from './options.js'

/** The strategy name these handlers are registered under; cookies are sealed per scheme. */
const SCHEME = 'OIDC'

/**
 * These tests exercise the strategy, not a store implementation, so they use the smallest store that satisfies the
 * contract. The shipped `TestCookieSessionStore` lives in `@caffeinejs/testing/http`, which depends on this package:
 * importing it back would make the dependency circular for no gain here.
 */
class FakeSessionStore implements CookieSessionStore {
  readonly sessions = new Map<string, StoredCookieSession>()

  async store(key: string, session: StoredCookieSession): Promise<void> {
    this.sessions.set(key, session)
  }

  async retrieve(key: string): Promise<StoredCookieSession | undefined> {
    return this.sessions.get(key)
  }

  async remove(key: string): Promise<void> {
    this.sessions.delete(key)
  }

  async removeBySubject(subject: string, issuingScheme?: string): Promise<void> {
    for (const [key, stored] of this.sessions) {
      const known = issuingScheme === undefined ? stored.subject : (stored.session.loginSubject ?? stored.subject)
      if (known === subject && (issuingScheme === undefined || stored.session.issuingScheme === issuingScheme)) {
        this.sessions.delete(key)
      }
    }
  }
}

const SESSION_SECRET = 'test-session-secret-at-least-32-chars!!'
const CLIENT_ID = 'test-client-id'
const ISSUER = 'https://accounts.example.com'
const CALLBACK_URL = 'https://app.example.com/auth/callback'
const CALLBACK_PATH = '/auth/callback'
const END_SESSION = `${ISSUER}/logout`
const SUBJECT = 'user123'
const EMAIL = 'jane.doe@example.com'
const ACCESS_TOKEN = 'the-access-token'

function makeBaseOptions(overrides: Partial<OIDCAuthenticationOptions> = {}): OIDCAuthenticationOptions {
  return {
    clientID: CLIENT_ID,
    clientSecret: 'test-client-secret',
    discoveryURL: ISSUER,
    issuer: ISSUER,
    callbackURL: CALLBACK_URL,
    sessionSecret: SESSION_SECRET,
    stateCookieName: '__oidc_state',
    defaultRedirectPath: '/',
    scopes: ['openid', 'email'],
    secureCookie: false,
    ...overrides,
  }
}

function makeCtx(
  overrides: Partial<{
    url: string
    cookies: Record<string, string>
    query: Record<string, string>
  }> = {},
) {
  const cookies = overrides.cookies ?? {}
  const query = overrides.query ?? {}
  const cookie = vi.fn().mockReturnThis()
  const deleteCookie = vi.fn().mockReturnThis()
  const redirect = vi.fn().mockReturnThis()
  const status = vi.fn().mockReturnThis()
  const header = vi.fn().mockReturnThis()

  const ctx = {
    req: {
      url: overrides.url ?? '/dashboard',
      cookie: (name?: string) => (name === undefined ? cookies : cookies[name]),
      query: (key?: string) => (key === undefined ? query : query[key]),
      header: () => undefined,
    },
    signal: new AbortController().signal,
    cookie,
    deleteCookie,
    redirect,
    status,
    header,
  } as unknown as IContext

  return { ctx, cookie, deleteCookie, redirect, status, header }
}

const DISCOVERY_DOCUMENT = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/auth`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/.well-known/jwks.json`,
  code_challenge_methods_supported: ['S256'],
}

describe('OIDCAuthenticationHandler signing in to a cookie scheme with a session store', () => {
  const issued: { idToken?: string } = {}
  let privateKey: CryptoKey
  let jwksResolver: (uri: string) => JWTVerifyGetKey
  let store: FakeSessionStore

  beforeEach(async () => {
    const pair = await generateKeyPair('RS256')
    privateKey = pair.privateKey
    const jwk = await exportJWK(pair.publicKey)
    const localJwks = createLocalJWKSet({ keys: [{ ...jwk, kid: 'k1', use: 'sig' }] })
    jwksResolver = () => localJwks as JWTVerifyGetKey
    store = new FakeSessionStore()
    issued.idToken = undefined
  })

  afterEach(() => vi.unstubAllGlobals())

  function mockFetch(nonce: string, discovery: Record<string, unknown> = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, opts?: RequestInit) => {
        if (typeof url === 'string' && url.includes('.well-known')) {
          return {
            ok: true,
            json: () => Promise.resolve({ ...DISCOVERY_DOCUMENT, end_session_endpoint: END_SESSION, ...discovery }),
          }
        }
        if (opts?.method === 'POST') {
          issued.idToken = await new SignJWT({ sub: SUBJECT, email: EMAIL, nonce })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer(ISSUER)
            .setAudience(CLIENT_ID)
            .setIssuedAt()
            .setExpirationTime('1h')
            .sign(privateKey)
          return {
            ok: true,
            json: () => Promise.resolve({ id_token: issued.idToken, access_token: ACCESS_TOKEN, token_type: 'Bearer' }),
          }
        }
        return { ok: false, status: 404 }
      }),
    )
  }

  /** The strategy signing in to a `Cookie` scheme that keeps its sessions in `store`. */
  function signingIn(overrides: Partial<OIDCAuthenticationOptions> = {}) {
    const handler = new OIDCAuthenticationHandler('OIDC', makeBaseOptions({ jwksResolver, ...overrides }))
    const { service, cookie } = wireSignIn(handler, { cookie: c => c.sessionStore(store) })

    return { handler, service, sessionCookie: cookie.options.cookieName! }
  }

  /** Runs a full authorization callback and returns the value of the session cookie it set. */
  async function signIn(
    handler: OIDCAuthenticationHandler,
    sessionCookie: string,
    discovery: Record<string, unknown> = {},
  ): Promise<string> {
    const nonce = 'test-nonce'
    mockFetch(nonce, discovery)
    const stateCookie = await encodeState(
      {
        state: 'st',
        nonce,
        codeVerifier: 'cv',
        pkceMethod: 'S256',
        returnTo: '/dashboard',
        scheme: SCHEME,
        issuer: ISSUER,
      },
      SESSION_SECRET,
      SCHEME,
    )

    const { ctx, cookie } = makeCtx({
      url: CALLBACK_PATH,
      cookies: { '__oidc_state.st': stateCookie },
      query: { code: 'auth-code', state: 'st' },
    })

    await handler.processCallback(ctx)

    return cookie.mock.calls.find(c => c[0] === sessionCookie)![1] as string
  }

  describe('saveTokens', () => {
    it('keeps no tokens in the stored session unless asked', async () => {
      const { handler, sessionCookie } = signingIn()
      await signIn(handler, sessionCookie)

      expect([...store.sessions.values()].map(stored => stored.tokens)).toEqual([undefined])
    })

    it('keeps the provider tokens in the stored session, and only there', async () => {
      const { handler, sessionCookie } = signingIn({ saveTokens: true })
      const value = await signIn(handler, sessionCookie)

      expect([...store.sessions.values()].map(stored => stored.tokens)).toEqual([
        { idToken: issued.idToken, accessToken: ACCESS_TOKEN, tokenType: 'Bearer' },
      ])
      // The cookie is an opaque reference to them: opened, it holds the key of the stored session and the token's
      // own timestamps, and nothing else.
      const payload = await unsealJWT<Record<string, unknown>>(
        value,
        'session-ref+jwt',
        SIGN_IN_SECRET,
        'caffeine:cookie:session-ref+jwt:Cookie',
      )
      expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'key'])
      expect([...store.sessions.keys()]).toEqual([payload.key])
    })

    it('hands the tokens back on the ticket the strategy authenticates', async () => {
      const { handler, service, sessionCookie } = signingIn({ saveTokens: true })
      const value = await signIn(handler, sessionCookie)

      const result = await service.authenticate(makeCtx({ cookies: { [sessionCookie]: value } }).ctx, 'OIDC')

      expect(result.ticket!.properties!.tokens).toEqual({
        idToken: issued.idToken,
        accessToken: ACCESS_TOKEN,
        tokenType: 'Bearer',
      })
    })
  })

  describe('RP-initiated logout', () => {
    it('redirects to the provider with the id_token_hint', async () => {
      const { handler, sessionCookie } = signingIn({
        saveTokens: true,
        postLogoutRedirectURI: 'https://app.example.com/goodbye',
      })
      const value = await signIn(handler, sessionCookie)

      const { ctx, redirect } = makeCtx({ cookies: { [sessionCookie]: value } })
      await handler.signOut(ctx)

      const url = new URL(redirect.mock.calls[0][0] as string)
      expect(url.origin + url.pathname).toBe(END_SESSION)
      expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)
      expect(url.searchParams.get('id_token_hint')).toBe(issued.idToken)
      expect(url.searchParams.get('post_logout_redirect_uri')).toBe('https://app.example.com/goodbye')
    })

    /**
     * The whole point of the redirect. Ending only the local session leaves the provider's alive, so the next
     * sign-in re-authenticates with no prompt and the user believes they signed out — on a shared machine the next
     * person is one click from their account.
     */
    it('drops the local session as well as redirecting', async () => {
      const { handler, service, sessionCookie } = signingIn({ saveTokens: true })
      const value = await signIn(handler, sessionCookie)
      expect(store.sessions.size).toBe(1)

      const { ctx, deleteCookie, redirect } = makeCtx({ cookies: { [sessionCookie]: value } })
      await handler.signOut(ctx)

      expect(redirect).toHaveBeenCalledOnce()
      expect(store.sessions.size).toBe(0)
      expect(deleteCookie).toHaveBeenCalledWith(sessionCookie, expect.any(Object))

      const after = await service.authenticate(makeCtx({ cookies: { [sessionCookie]: value } }).ctx, 'Cookie')
      expect(after.succeeded).toBe(false)
    })

    it('still signs out locally when no tokens were saved', async () => {
      const { handler, sessionCookie } = signingIn()
      const value = await signIn(handler, sessionCookie)

      const { ctx, redirect } = makeCtx({ cookies: { [sessionCookie]: value } })
      await handler.signOut(ctx)

      const url = new URL(redirect.mock.calls[0][0] as string)
      // Omitted rather than faked: sending some other session's token would be worse.
      expect(url.searchParams.get('id_token_hint')).toBeNull()
      expect(store.sessions.size).toBe(0)
    })

    it('reports a provider that advertises no end_session_endpoint', async () => {
      const { handler, sessionCookie } = signingIn()
      const value = await signIn(handler, sessionCookie, { end_session_endpoint: undefined })

      const err = await handler.signOut(makeCtx({ cookies: { [sessionCookie]: value } }).ctx).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(ErrOIDCConfiguration)
      expect(err).toMatchObject({ code: 'ERR_OIDC_CONFIGURATION' })
      expect(store.sessions.size).toBe(0)
    })

    /**
     * Local sign-out must not depend on the IdP being reachable. With endSessionEndpoint configured, no discovery is
     * needed at all; the previous order resolved discovery first, so a down /.well-known left the user fully
     * authenticated behind a 500.
     */
    it('signs out locally even when the discovery endpoint is unreachable', async () => {
      const { handler, sessionCookie } = signingIn({
        saveTokens: true,
        discoveryCacheTTL: 0,
        endSessionEndpoint: END_SESSION,
      })
      const value = await signIn(handler, sessionCookie)
      expect(store.sessions.size).toBe(1)

      // The discovery endpoint is now down; a configured end-session URL must make it irrelevant.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new Error('discovery endpoint is down')
        }),
      )

      const { ctx, redirect, deleteCookie } = makeCtx({ cookies: { [sessionCookie]: value } })
      await handler.signOut(ctx)

      expect(store.sessions.size).toBe(0)
      expect(deleteCookie).toHaveBeenCalledWith(sessionCookie, expect.any(Object))
      const url = new URL(redirect.mock.calls[0][0] as string)
      expect(url.origin + url.pathname).toBe(END_SESSION)
    })

    it('drops the local session even when no logout endpoint can be resolved', async () => {
      const { handler, sessionCookie } = signingIn()
      const value = await signIn(handler, sessionCookie, { end_session_endpoint: undefined })
      expect(store.sessions.size).toBe(1)

      // Revoke runs before the endpoint is resolved, so the session is gone even though the call ultimately rejects
      // for want of an end_session_endpoint.
      const { ctx } = makeCtx({ cookies: { [sessionCookie]: value } })
      const err = await handler.signOut(ctx).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ErrOIDCConfiguration)
      expect(err).toMatchObject({ code: 'ERR_OIDC_CONFIGURATION' })
      expect(store.sessions.size).toBe(0)
    })

    // The sign-in scheme's session is shared: a user the application signed in with a password is not this
    // strategy's to sign out, and nobody is sent to the provider for them.
    it('leaves a session another scheme issued alone', async () => {
      const { handler, service, sessionCookie } = signingIn({ saveTokens: true })
      mockFetch('unused')

      const login = makeCtx()
      const password = new Principal(true, new Identity('Credentials', true, [new Claim('sub', 'alice', '')], 'roles'))
      await service.persist(login.ctx, 'Cookie', new AuthenticationTicket(password, 'Cookie'))
      const value = login.cookie.mock.calls.find(c => c[0] === sessionCookie)![1] as string

      const { ctx, redirect, deleteCookie } = makeCtx({ cookies: { [sessionCookie]: value } })
      await handler.signOut(ctx)

      expect(redirect).not.toHaveBeenCalled()
      expect(deleteCookie).not.toHaveBeenCalled()
      expect(store.sessions.size).toBe(1)

      const still = await service.authenticate(makeCtx({ cookies: { [sessionCookie]: value } }).ctx, 'Cookie')
      expect(still.succeeded).toBe(true)
    })

    // Whose session the cookie holds cannot be told while the store is down: nothing is ended, and the sign-out fails
    // instead of reporting success.
    it('neither ends nor reports as ended a session whose store it cannot read', async () => {
      const { handler, service, sessionCookie } = signingIn({ saveTokens: true })
      mockFetch('unused')
      const login = makeCtx()
      const password = new Principal(true, new Identity('Credentials', true, [new Claim('sub', 'alice', '')], 'roles'))
      await service.persist(login.ctx, 'Cookie', new AuthenticationTicket(password, 'Cookie'))
      const value = login.cookie.mock.calls.find(c => c[0] === sessionCookie)![1] as string
      const outage = new Error('store is down')
      const retrieve = vi.spyOn(store, 'retrieve').mockRejectedValue(outage)

      const revoking = handler.revoke(makeCtx({ cookies: { [sessionCookie]: value } }).ctx)
      await expect(revoking).rejects.toBeInstanceOf(ErrAuthSessionStoreUnavailable)
      await expect(revoking).rejects.toHaveProperty('cause', outage)

      const signingOut = makeCtx({ cookies: { [sessionCookie]: value } })
      await expect(handler.signOut(signingOut.ctx)).rejects.toBeInstanceOf(ErrAuthSessionStoreUnavailable)
      expect(signingOut.redirect).not.toHaveBeenCalled()

      retrieve.mockRestore()
      expect(store.sessions.size).toBe(1)
    })

    // Whose session an unreadable cookie held cannot be told, so nobody is sent to this provider for it.
    it('sends nobody to the provider for a session it cannot read', async () => {
      const { handler, sessionCookie } = signingIn({ saveTokens: true })
      await signIn(handler, sessionCookie)

      const { ctx, redirect } = makeCtx({ cookies: { [sessionCookie]: 'not-a-sealed-reference' } })
      await handler.signOut(ctx)

      expect(redirect).not.toHaveBeenCalled()
    })

    // Signed out here already, the provider may still hold a session: ending it there is what is asked for.
    it('sends a browser signed out here to the provider, with no id_token_hint', async () => {
      const { handler, sessionCookie } = signingIn({ saveTokens: true })
      await signIn(handler, sessionCookie)

      const { ctx, redirect } = makeCtx()
      await handler.signOut(ctx)

      const url = new URL(redirect.mock.calls[0][0] as string)
      expect(url.origin + url.pathname).toBe(END_SESSION)
      expect(url.searchParams.has('id_token_hint')).toBe(false)
    })
  })
})
