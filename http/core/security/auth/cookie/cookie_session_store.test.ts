import { CaffeineIoC } from '@caffeinejs/di'
import { Day, Hour, Minute, Second, type Duration } from '@caffeinejs/std/duration'
import { describe, it, expect, vi } from 'vitest'

import { createWebApplication } from '../../../../application.js'
import type { IContext } from '../../../../context.js'
import { Args, Authentication, Authorize, Controller, Get, $p } from '../../../../index.js'
import { adapter } from '../../../../platform/adapter.testkit.js'
import { Claim, Identity, Principal } from '../../identity.js'
import { authentication } from '../../security.js'
import type { CredentialUser } from '../credentials/index.js'
import { buildCredentialPrincipal, UserProvider } from '../credentials/index.js'
import { ErrAuthConfiguration } from '../errors.js'
import { unsealJWT } from '../internal/sealed_jwt.js'
import { nowSeconds, type SeriesTokenRecord, type SeriesTokenRotation } from '../internal/series_token.js'
import { AuthenticationTicket, type RemoteAuthenticationTokens } from '../ticket.js'
import { openSessionRef, sealSession } from './_session_cookie.js'
import { CookieAuthenticationHandler } from './cookie.js'
import { CookieAuthenticationOptionsBuilder } from './cookie_options.js'
import {
  assertValidSession,
  type CookieSession,
  type CookieSessionStore,
  type StoredCookieSession,
} from './cookie_session_store.js'
import { RememberMeTokenStore } from './remember_me_token_store.js'

const SECRET = 'session-secret-that-is-at-least-32-bytes!'
const NEWER = 'a-newer-session-secret-of-32-characters-or-more'
const SESSION = 'caf.session'
const REMEMBER = 'caf.remember'
const SUBJECT = 'user123'
const USER: CredentialUser = { id: SUBJECT, passwordHash: 'x', securityStamp: 'stamp-1', claims: [] }
const EMAIL = 'jane.doe@example.com'

/**
 * These tests exercise the cookie scheme, not a store implementation, so they use the smallest store that satisfies
 * the contract. The shipped `TestCookieSessionStore` lives in `@caffeinejs/testing/http`, which depends on this
 * package: importing it back would make the dependency circular for no gain here.
 */
class FakeSessionStore implements CookieSessionStore {
  readonly sessions = new Map<string, StoredCookieSession>()
  /** Every key `store` was called with, in order. */
  readonly keys: string[] = []
  /** The ttl each `store` call was given, in order. */
  readonly ttls: Duration[] = []

  async store(key: string, session: StoredCookieSession, ttl: Duration): Promise<void> {
    this.keys.push(key)
    this.ttls.push(ttl)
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

/** A store that wraps another and fails the calls a test names. */
class FailingSessionStore extends FakeSessionStore {
  constructor(
    readonly failure: Error,
    readonly failing: Array<'store' | 'retrieve' | 'remove'>,
  ) {
    super()
  }

  override async store(key: string, session: StoredCookieSession, ttl: Duration): Promise<void> {
    if (this.failing.includes('store')) {
      throw this.failure
    }

    return super.store(key, session, ttl)
  }

  override async retrieve(key: string): Promise<StoredCookieSession | undefined> {
    if (this.failing.includes('retrieve')) {
      throw this.failure
    }

    return super.retrieve(key)
  }

  override async remove(key: string): Promise<void> {
    if (this.failing.includes('remove')) {
      throw this.failure
    }

    return super.remove(key)
  }
}

class FakeRememberStore implements RememberMeTokenStore {
  readonly map = new Map<string, SeriesTokenRecord>()
  create(record: SeriesTokenRecord): void {
    this.map.set(record.series, { ...record })
  }

  findBySeries(series: string): SeriesTokenRecord | null {
    const record = this.map.get(series)
    return record === undefined ? null : { ...record }
  }

  rotate(series: string, expectedTokenHash: string, rotation: SeriesTokenRotation): boolean {
    const record = this.map.get(series)
    if (record === undefined || record.tokenHash !== expectedTokenHash) {
      return false
    }

    Object.assign(record, rotation)
    return true
  }

  remove(series: string): void {
    this.map.delete(series)
  }

  removeBySubject(subject: string): void {
    for (const [series, record] of this.map) {
      if (record.subject === subject) {
        this.map.delete(series)
      }
    }
  }
}

class FakeUserProvider extends UserProvider {
  findByIdentifier(): CredentialUser | null {
    return null
  }

  override findById(id: string): CredentialUser | null {
    return id === SUBJECT ? USER : null
  }
}

function makeCtx(initial: Record<string, string> = {}, signal: AbortSignal = new AbortController().signal) {
  const jar: Record<string, string> = { ...initial }
  const setCookie = vi.fn((name: string, value: string) => {
    jar[name] = value
  })
  const deleteCookie = vi.fn((name: string) => {
    delete jar[name]
  })
  const ctx = {
    req: { cookie: (name: string) => jar[name], basePath: '' },
    cookie: setCookie,
    deleteCookie,
    status: vi.fn().mockReturnThis(),
    header: vi.fn().mockReturnThis(),
    signal,
  } as unknown as IContext
  return { ctx, jar, setCookie, deleteCookie }
}

function makeHandler(
  store: CookieSessionStore | undefined,
  configure: (options: CookieAuthenticationOptionsBuilder) => void = () => {},
) {
  const builder = new CookieAuthenticationOptionsBuilder().sessionSecret(SECRET)
  if (store !== undefined) {
    builder.sessionStore(store)
  }

  configure(builder)
  return new CookieAuthenticationHandler('Cookie', builder.build())
}

function principal(sub = SUBJECT): Principal {
  return new Principal(
    true,
    new Identity('Google', true, [
      new Claim('sub', sub, 'https://accounts.example.com'),
      new Claim('email', EMAIL, ''),
    ]),
  )
}

/** Signs `ticket` in, as a browser holding `existing` would, and hands back the cookie it was given. */
async function signIn(
  handler: CookieAuthenticationHandler,
  ticket: AuthenticationTicket = new AuthenticationTicket(principal(), 'Google'),
  existing: Record<string, string> = {},
) {
  const sent = makeCtx(existing)
  await handler.persist(sent.ctx, ticket)

  return { ...sent, cookie: sent.jar[SESSION]! }
}

async function authenticate(handler: CookieAuthenticationHandler, cookie: string) {
  const sent = makeCtx({ [SESSION]: cookie })
  return { ...sent, result: await handler.authenticate(sent.ctx) }
}

describe('a cookie scheme with a session store', () => {
  describe('sign-in', () => {
    it('authenticates from the stored session', async () => {
      const handler = makeHandler(new FakeSessionStore())
      const { cookie } = await signIn(handler)

      const { result } = await authenticate(handler, cookie)

      expect(result.succeeded).toBe(true)
      expect(result.ticket!.principal.findFirst('sub')?.value).toBe(SUBJECT)
      expect(result.ticket!.principal.findFirst('email')?.value).toBe(EMAIL)
    })

    // The reference's lifetime starts once the session is stored: a store slower than it must not hand out a dead cookie.
    it('authenticates from a reference whose session took longer than maxAge to store', async () => {
      class SlowSessionStore extends FakeSessionStore {
        override async store(key: string, session: StoredCookieSession, ttl: Duration): Promise<void> {
          vi.setSystemTime(Date.now() + 9 * Hour)
          await super.store(key, session, ttl)
        }
      }
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now())

      try {
        const handler = makeHandler(new SlowSessionStore(), o => o.maxAge(8 * Hour))
        const { cookie } = await signIn(handler)

        expect((await authenticate(handler, cookie)).result.succeeded).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })

    // The reference lives as long as the session it points to: time spent removing the previous session is not added.
    it('counts the reference expiry from when the session was stored, not from when the previous one was removed', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now())

      try {
        const store = new FakeSessionStore()
        const handler = makeHandler(store, o => o.maxAge(8 * Hour))
        const first = await signIn(handler)
        // A minute on, so the replacement's expiry cannot be the previous reference's.
        vi.setSystemTime(Date.now() + 1 * Minute)
        const [previous] = [...store.sessions.keys()]
        const remove = store.remove.bind(store)
        vi.spyOn(store, 'remove').mockImplementation(async key => {
          if (key === previous) {
            vi.setSystemTime(Date.now() + 1 * Hour)
          }

          return remove(key)
        })
        const storedAt = nowSeconds()

        const second = await signIn(handler, undefined, { [SESSION]: first.cookie })

        expect((await openSessionRef(second.cookie, SECRET, 'Cookie')).exp).toBe(storedAt + (8 * Hour) / Second)
      } finally {
        vi.useRealTimers()
      }
    })

    // The claims never leave the server at all, a strictly stronger statement than the sealed cookie's, which
    // merely keeps them unreadable.
    it('puts no claim value in the cookie, not even encrypted', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const inline = (await signIn(makeHandler(undefined))).cookie

      // The reference opened: its whole payload is the key and the token's own timestamps, nothing of the session.
      const payload = await unsealJWT<Record<string, unknown>>(
        cookie,
        'session-ref+jwt',
        SECRET,
        'caffeine:cookie:session-ref+jwt:Cookie',
      )
      expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'key'])
      expect(payload.key).toBe(store.keys[0])
      // The cookie is an opaque key, so it is far shorter than one carrying the claims.
      expect(cookie.length).toBeLessThan(inline.length)
      expect(
        [...store.sessions.values()].map(stored => stored.session.identities[0]!.claims.map(c => c.value)),
      ).toEqual([[SUBJECT, EMAIL]])
    })

    it('keeps an ordinary session for the configured maxAge', async () => {
      const store = new FakeSessionStore()

      await signIn(makeHandler(store, o => o.maxAge(2 * Hour)))

      expect(store.ttls).toEqual([2 * Hour])
    })

    it('keeps a persistent session for the configured rememberMeMaxAge without durable remember-me', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store, o => o.maxAge(2 * Hour).rememberMeMaxAge(3 * Day))

      await signIn(handler, new AuthenticationTicket(principal(), 'Google', { isPersistent: true }))

      expect(store.ttls).toEqual([3 * Day])
    })

    it('stores exactly one session per sign-in', async () => {
      const store = new FakeSessionStore()
      await signIn(makeHandler(store))

      expect(store.sessions.size).toBe(1)
    })

    it('removes the previous session when signing in again', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const first = await signIn(handler)
      expect(store.sessions.size).toBe(1)

      const second = await signIn(handler, undefined, { [SESSION]: first.cookie })

      // The old session would otherwise linger, revocable by nobody, until its ttl expired.
      expect(store.sessions.size).toBe(1)
      expect((await authenticate(handler, first.cookie)).result.succeeded).toBe(false)
      expect((await authenticate(handler, second.cookie)).result.succeeded).toBe(true)
    })

    // The key is the bearer credential for the whole session. The scheme owns its generation, so a store cannot
    // substitute something predictable.
    it('mints a distinct 43-character key per sign-in', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)

      for (let i = 0; i < 3; i++) {
        await signIn(handler)
      }

      expect(store.keys).toHaveLength(3)
      expect(new Set(store.keys).size).toBe(3)
      for (const key of store.keys) {
        expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
      }
    })

    it('keeps the key of the session in the cookie, and the principal, subject and issuing scheme in the store', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))

      const { key } = await openSessionRef(cookie, SECRET, 'Cookie')

      expect(store.keys).toEqual([key])
      expect(store.sessions.get(key)).toEqual({
        subject: SUBJECT,
        tokens: undefined,
        session: {
          authenticated: true,
          identities: [
            {
              authenticationType: 'Google',
              authenticated: true,
              roleClaimType: 'roles',
              claims: [
                { type: 'sub', value: SUBJECT, issuer: 'https://accounts.example.com' },
                { type: 'email', value: EMAIL, issuer: '' },
              ],
            },
          ],
          persistent: false,
          issuingScheme: 'Google',
        },
      })
    })

    it('hands the ticket the tokens and the issuing scheme the session was signed in with', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const tokens: RemoteAuthenticationTokens = {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        idToken: 'id-token',
        tokenType: 'Bearer',
        expiresIn: 1 * Hour,
        scope: 'openid email',
      }
      const { cookie } = await signIn(
        handler,
        new AuthenticationTicket(principal(), 'Cookie', { issuingScheme: 'Google', tokens }),
      )

      const { result } = await authenticate(handler, cookie)

      expect(result.ticket!.properties).toEqual({ issuingScheme: 'Google', tokens })
      expect(cookie).not.toContain('refresh-token')
    })

    // A provider's user linked to an application user signs in under the application's id: the provider's own
    // subject travels beside it, so the session can still be revoked by what the provider calls the user.
    it('keeps the subject the issuing scheme knows the user by, and hands it back', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const { cookie } = await signIn(
        handler,
        new AuthenticationTicket(principal(), 'Cookie', { issuingScheme: 'Google', loginSubject: 'g-1' }),
      )

      const { result } = await authenticate(handler, cookie)

      expect(result.ticket!.properties?.loginSubject).toBe('g-1')
      expect([...store.sessions.values()][0]!.session.loginSubject).toBe('g-1')
    })

    // A session of the application's own user still proves it came from the user's record once read back, so it can be
    // remembered when signed in again; the stamp travels beside the claims, never among them.
    it('keeps the security stamp of the identity, out of its claims', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const { cookie } = await signIn(handler, new AuthenticationTicket(buildCredentialPrincipal(USER), 'Cookie'))

      const { result } = await authenticate(handler, cookie)

      expect(result.ticket!.principal.identities[0]!.securityStamp).toBe('stamp-1')
      expect(result.ticket!.principal.claims().map(c => c.value)).not.toContain('stamp-1')
      expect([...store.sessions.values()][0]!.session.identities[0]!.securityStamp).toBe('stamp-1')
    })

    it('fails closed when a stored identity carries a security stamp that is not a string', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      for (const stored of store.sessions.values()) {
        Object.assign(stored.session.identities[0]!, { securityStamp: 42 })
      }

      const { result } = await authenticate(makeHandler(store), cookie)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })

    it('keeps the login subject when the authenticated ticket is signed in again', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const first = await signIn(
        handler,
        new AuthenticationTicket(principal(), 'Cookie', { issuingScheme: 'Google', loginSubject: 'g-1' }),
      )
      const { result } = await authenticate(handler, first.cookie)
      store.sessions.clear()

      await signIn(handler, result.ticket!)

      expect([...store.sessions.values()][0]!.session.loginSubject).toBe('g-1')
    })

    it('refuses a principal without a "sub" claim, which no removeBySubject could reach', async () => {
      const store = new FakeSessionStore()
      const { ctx, setCookie } = makeCtx()
      const nameless = new Principal(true, new Identity('Google', true, [new Claim('email', EMAIL, '')]))

      await expect(
        makeHandler(store).persist(ctx, new AuthenticationTicket(nameless, 'Google')),
      ).rejects.toBeInstanceOf(ErrAuthConfiguration)

      expect(store.sessions.size).toBe(0)
      expect(setCookie).not.toHaveBeenCalled()
    })

    it('fails the sign-in when the store cannot keep the session, writing no cookie', async () => {
      const failure = new Error('store is down')
      const { ctx, setCookie } = makeCtx()

      await expect(
        makeHandler(new FailingSessionStore(failure, ['store'])).persist(
          ctx,
          new AuthenticationTicket(principal(), 'Google'),
        ),
      ).rejects.toBe(failure)

      expect(setCookie).not.toHaveBeenCalled()
    })

    it('writes the session of a remember-me restore to the store', async () => {
      const store = new FakeSessionStore()
      const remember = new FakeRememberStore()
      const handler = makeHandler(store, o => o.rememberMe())
      handler.setRememberDeps({ get: () => remember }, { get: () => new FakeUserProvider() })
      const first = await signIn(
        handler,
        new AuthenticationTicket(buildCredentialPrincipal(USER), 'Cookie', { isPersistent: true }),
      )
      // The session ran out; the remember-me credential did not.
      store.sessions.clear()

      const restored = makeCtx({ [REMEMBER]: first.jar[REMEMBER]! })
      const result = await handler.authenticate(restored.ctx)

      expect(result.succeeded).toBe(true)
      expect(store.sessions.size).toBe(1)
      const next = await authenticate(handler, restored.jar[SESSION]!)
      expect(next.result.succeeded).toBe(true)
      expect(next.result.ticket!.properties).toEqual({ issuingScheme: 'Cookie', tokens: undefined })
    })

    // A sign-in that fails must not cost the browser the user it remembers.
    it('keeps the remember-me credential when storing the replacement session fails', async () => {
      const store = new FakeSessionStore()
      const remember = new FakeRememberStore()
      const handler = makeHandler(store, o => o.rememberMe())
      handler.setRememberDeps({ get: () => remember }, { get: () => new FakeUserProvider() })
      const first = await signIn(
        handler,
        new AuthenticationTicket(buildCredentialPrincipal(USER), 'Cookie', { isPersistent: true }),
      )
      const remembered = first.jar[REMEMBER]!
      const store_ = vi.spyOn(store, 'store').mockRejectedValueOnce(new Error('store is down'))

      await expect(
        signIn(handler, new AuthenticationTicket(principal('bob'), 'Google'), { [REMEMBER]: remembered }),
      ).rejects.toThrow()
      store_.mockRestore()

      const restored = makeCtx({ [REMEMBER]: remembered })
      expect((await handler.authenticate(restored.ctx)).succeeded).toBe(true)
    })

    // A callback from another site may not carry the remember-me cookie at all: the browser still forgets it.
    it('clears the remember-me cookie on a sign-in that does not ask to be remembered, even when none was sent', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store, o => o.rememberMe())
      handler.setRememberDeps({ get: () => new FakeRememberStore() }, { get: () => new FakeUserProvider() })

      const { deleteCookie } = await signIn(handler, new AuthenticationTicket(principal('bob'), 'Google'))

      expect(deleteCookie.mock.calls.map(call => call[0])).toEqual([REMEMBER])
    })
  })

  describe('revocation', () => {
    // The whole reason the store exists: a cookie that already authenticated must stop working the moment the
    // session behind it is revoked, without waiting for its ttl.
    it('rejects a previously valid cookie after removeBySubject', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const { cookie } = await signIn(handler)
      expect((await authenticate(handler, cookie)).result.succeeded).toBe(true)

      await store.removeBySubject(SUBJECT)

      const { result } = await authenticate(handler, cookie)
      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })

    // Two identity providers may each have a user with the same subject.
    it('leaves a session another scheme issued when revoking by subject and issuing scheme', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const google = await signIn(handler, new AuthenticationTicket(principal('123'), 'Google'))
      const github = await signIn(handler, new AuthenticationTicket(principal('123'), 'GitHub'))

      await store.removeBySubject('123', 'GitHub')

      expect((await authenticate(handler, google.cookie)).result.succeeded).toBe(true)
      expect((await authenticate(handler, github.cookie)).result.succeeded).toBe(false)
    })

    it('revoke() drops the stored session and clears the cookie', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const { cookie } = await signIn(handler)

      const { ctx, deleteCookie } = makeCtx({ [SESSION]: cookie })
      await handler.revoke(ctx)

      expect(store.sessions.size).toBe(0)
      expect(deleteCookie).toHaveBeenCalledWith(SESSION, expect.any(Object))
      expect((await authenticate(handler, cookie)).result.succeeded).toBe(false)
    })

    // The failure is surfaced, since a sign-out that did not revoke must not report success, but the browser's copy
    // is cleared regardless.
    it('revoke() clears the cookies even when the store throws, and rejects with its error', async () => {
      const failure = new Error('store is down')
      const store = new FailingSessionStore(failure, ['remove'])
      const handler = makeHandler(store)
      const { cookie } = await signIn(handler)

      const { ctx, deleteCookie } = makeCtx({ [SESSION]: cookie })

      await expect(handler.revoke(ctx)).rejects.toBe(failure)
      expect(deleteCookie).toHaveBeenCalledWith(SESSION, expect.any(Object))
    })

    it('revoke() clears the cookie when there is no readable reference', async () => {
      const store = new FakeSessionStore()
      const { ctx, deleteCookie } = makeCtx({ [SESSION]: 'not.a.token' })

      await expect(makeHandler(store).revoke(ctx)).resolves.toBeUndefined()
      expect(deleteCookie).toHaveBeenCalledWith(SESSION, expect.any(Object))
    })

    it('revoke() drops a session whose reference an older secret sealed', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))

      await makeHandler(store, o => o.sessionSecret([NEWER, SECRET])).revoke(makeCtx({ [SESSION]: cookie }).ctx)

      expect(store.sessions.size).toBe(0)
    })

    it('removes the stored session when validatePrincipal rejects it, and clears the cookie', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))

      const { result, deleteCookie } = await authenticate(
        makeHandler(store, o => o.validatePrincipal(() => null)),
        cookie,
      )

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeUndefined()
      expect(store.sessions.size).toBe(0)
      expect(deleteCookie).toHaveBeenCalledWith(SESSION, expect.any(Object))
    })
  })

  describe('failure modes', () => {
    // Signing in again must not cost the session the browser holds: a write that fails leaves it working.
    it('keeps the session in hand when storing its replacement fails', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const failing = new FailingSessionStore(new Error('store is down'), ['store'])
      failing.sessions.set(...[...store.sessions.entries()][0]!)

      await expect(signIn(makeHandler(failing), undefined, { [SESSION]: cookie })).rejects.toThrow()

      expect((await authenticate(makeHandler(failing), cookie)).result.succeeded).toBe(true)
    })

    // A client that left would never receive the cookie: nothing is stored for it.
    it('stores nothing for a client that left before the session was written', async () => {
      const store = new FakeSessionStore()
      const controller = new AbortController()
      controller.abort()
      const sent = makeCtx({}, controller.signal)

      await expect(makeHandler(store).persist(sent.ctx, new AuthenticationTicket(principal(), 'Google'))).rejects.toBe(
        controller.signal.reason,
      )

      expect(store.sessions.size).toBe(0)
      expect(sent.setCookie).not.toHaveBeenCalled()
    })

    // Retiring the session in hand can fail too: the replacement goes again, and the browser keeps what it had.
    it('drops the replacement and keeps the session in hand when retiring it fails', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const [previous] = [...store.sessions.keys()]
      const failure = new Error('store is down')
      const remove = store.remove.bind(store)
      vi.spyOn(store, 'remove').mockImplementation(key => (key === previous ? Promise.reject(failure) : remove(key)))

      const replacing = makeHandler(store).persist(
        makeCtx({ [SESSION]: cookie }).ctx,
        new AuthenticationTicket(principal('bob'), 'Google'),
      )

      await expect(replacing).rejects.toBe(failure)
      expect([...store.sessions.keys()]).toEqual([previous])
      expect((await authenticate(makeHandler(store), cookie)).result.succeeded).toBe(true)
    })

    // A client that leaves while the session is being stored never receives its key: the session goes again.
    it('drops a session stored for a client that left while it was being stored', async () => {
      const store = new FakeSessionStore()
      const controller = new AbortController()
      const write = store.store.bind(store)
      vi.spyOn(store, 'store').mockImplementation(async (key, session, ttl) => {
        await write(key, session, ttl)
        controller.abort()
      })
      const sent = makeCtx({}, controller.signal)

      const failure = await makeHandler(store)
        .persist(sent.ctx, new AuthenticationTicket(principal(), 'Google'))
        .then(
          () => undefined,
          (e: unknown) => e,
        )

      expect(failure).toBe(controller.signal.reason)
      expect(store.sessions.size).toBe(0)
      expect(sent.setCookie).not.toHaveBeenCalled()
    })

    it('fails closed when a stored claim has lost its value', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const [key, stored] = [...store.sessions.entries()][0]!
      store.sessions.set(key, {
        ...stored,
        session: {
          ...stored.session,
          identities: [
            { ...stored.session.identities[0]!, claims: [{ type: 'verified', issuer: 'provider' }] as never },
          ],
        },
      })

      expect((await authenticate(makeHandler(store), cookie)).result.succeeded).toBe(false)
    })

    // A partially deserialized row must not stand in for a principal.
    it('fails closed when a stored claim is malformed', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const [key, stored] = [...store.sessions.entries()][0]!
      store.sessions.set(key, {
        ...stored,
        session: { ...stored.session, identities: [{ ...stored.session.identities[0]!, claims: [{}] as never }] },
      })

      expect((await authenticate(makeHandler(store), cookie)).result.succeeded).toBe(false)
    })

    // An outage must never be the reason someone is let in, and it says nothing about whether the session stands:
    // the cookie stays.
    it('fails closed when the store throws on retrieve, and keeps the cookie', async () => {
      const { cookie } = await signIn(makeHandler(new FakeSessionStore()))
      const failure = new Error('store is down')
      const onFail = vi.fn()

      const { result, deleteCookie } = await authenticate(
        makeHandler(new FailingSessionStore(failure, ['retrieve']), o => o.onFail(onFail)),
        cookie,
      )

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
      expect(result.error).not.toBe(failure)
      expect(result.error!.cause).toBe(failure)
      expect(onFail).toHaveBeenCalledOnce()
      expect(onFail.mock.calls[0]![1]).toBe(result.error)
      expect(deleteCookie).not.toHaveBeenCalled()
    })

    // A late response must not delete a newer session: a sign-in may have replaced this reference in one still on
    // its way, and clearing here could land after it.
    it('fails when the stored session is gone, and keeps the cookie', async () => {
      const store = new FakeSessionStore()
      const handler = makeHandler(store)
      const { cookie } = await signIn(handler)
      store.sessions.clear()
      const onFail = vi.fn()

      const { result, deleteCookie } = await authenticate(
        makeHandler(store, o => o.onFail(onFail)),
        cookie,
      )

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
      expect(onFail).toHaveBeenCalledOnce()
      expect(deleteCookie).not.toHaveBeenCalled()
    })

    // A deployment's store serializer can return a shape-invalid session (a dropped identity, a partial row). That
    // must fail closed like any other bad session, not throw out of authenticate() and 500 every request carrying
    // the cookie.
    it('fails closed when the stored login subject is not a string', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      for (const stored of store.sessions.values()) {
        Object.assign(stored.session, { loginSubject: 42 })
      }

      const { result } = await authenticate(makeHandler(store), cookie)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })

    it('fails closed when the store returns a malformed session', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const malformed = new FakeSessionStore()
      malformed.retrieve = async () => ({
        session: { issuingScheme: 'Google' } as unknown as CookieSession,
        subject: SUBJECT,
      })

      const { result, deleteCookie } = await authenticate(makeHandler(malformed), cookie)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
      expect(deleteCookie).not.toHaveBeenCalled()
    })

    it('returns none when no cookie is presented', async () => {
      const result = await makeHandler(new FakeSessionStore()).authenticate(makeCtx().ctx)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeUndefined()
    })

    it('fails when the reference points at a key that was never stored', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const { key } = await openSessionRef(cookie, SECRET, 'Cookie')
      store.sessions.delete(key)

      const { result } = await authenticate(makeHandler(store), cookie)

      expect(result.succeeded).toBe(false)
      expect(result.error).toBeInstanceOf(Error)
    })
  })

  // The two cookie shapes are sealed under different purposes, each with its own derived key, so neither can stand in
  // for the other. An inline session cookie is a complete credential on its own: accepting one while a store is
  // configured would route straight around revocation.
  describe('cookie purpose separation', () => {
    it('does not accept an inline session cookie when a store is configured', async () => {
      const inline = await sealSession(
        {
          identities: [
            {
              authenticationType: 'Google',
              authenticated: true,
              roleClaimType: 'roles',
              claims: [{ type: 'sub', value: SUBJECT, issuer: '' }],
            },
          ],
          authenticated: true,
          persistent: false,
          issuingScheme: 'Google',
        } satisfies CookieSession as unknown as Record<string, unknown>,
        SECRET,
        'Cookie',
        nowSeconds() + (1 * Hour) / Second,
      )

      const { result } = await authenticate(makeHandler(new FakeSessionStore()), inline)

      expect(result.succeeded).toBe(false)
    })

    it('does not accept a session reference when no store is configured', async () => {
      const { cookie } = await signIn(makeHandler(new FakeSessionStore()))

      const { result } = await authenticate(makeHandler(undefined), cookie)

      expect(result.succeeded).toBe(false)
    })
  })

  // The first secret seals and any opens. A reference an older one sealed goes back out under the first, with the
  // same key and expiry, so the older secret can be dropped once the longest session has run out.
  describe('rotating sessionSecret', () => {
    const rotated = (store: CookieSessionStore) => makeHandler(store, o => o.sessionSecret([NEWER, SECRET]))

    it('seals a reference an older secret opened with the first, keeping its key, expiry and persistence', async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(
        makeHandler(store),
        new AuthenticationTicket(principal(), 'Google', { isPersistent: true }),
      )

      const { result, setCookie } = await authenticate(rotated(store), cookie)

      expect(result.succeeded).toBe(true)
      const [name, resealed, opts] = setCookie.mock.calls[0] as unknown as [string, string, { maxAge: number }]
      const before = await openSessionRef(cookie, SECRET, 'Cookie')
      const after = await openSessionRef(resealed, NEWER, 'Cookie')

      expect(name).toBe(SESSION)
      expect(after.key).toBe(before.key)
      expect(after.exp).toBe(before.exp)
      await expect(openSessionRef(resealed, SECRET, 'Cookie')).rejects.toThrow()
      // What is left of the lifetime, in milliseconds: a count of seconds here would expire the cookie at once.
      expect(opts.maxAge).toBeGreaterThan(30 * Day - 5 * Second)
      expect(opts.maxAge).toBeLessThanOrEqual(30 * Day)
    })

    // Ten minutes on, `Date.now` still reads the second before the one `new Date()` reads: what was sealed is
    // copied, not recomputed.
    it("keeps a reference's expiry to the second when the clock turns over a second as it is sealed again", async () => {
      const store = new FakeSessionStore()
      const { cookie } = await signIn(makeHandler(store))
      const next = Math.ceil(Date.now() / 1000) * 1000 + 10 * Minute
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(next)
      const now = vi.spyOn(Date, 'now').mockReturnValue(next - 1)
      let setCookie: ReturnType<typeof makeCtx>['setCookie']

      try {
        ;({ setCookie } = await authenticate(rotated(store), cookie))
      } finally {
        now.mockRestore()
        vi.useRealTimers()
      }

      const resealed = setCookie.mock.calls[0]![1]
      expect((await openSessionRef(resealed, NEWER, 'Cookie')).exp).toBe(
        (await openSessionRef(cookie, SECRET, 'Cookie')).exp,
      )
    })
  })

  describe('without a session store', () => {
    it('still signs in with a self-contained session cookie', async () => {
      const handler = makeHandler(undefined)
      const { cookie } = await signIn(handler)

      const { result } = await authenticate(handler, cookie)

      expect(result.succeeded).toBe(true)
      expect(result.ticket!.principal.findFirst('sub')?.value).toBe(SUBJECT)
    })
  })

  // The store's error is the application's to log through `onFail`; what a client reads is the status.
  describe('in an application', () => {
    @Authorize()
    @Controller('/me')
    class MeController {
      @Args([$p.context()])
      @Get('/')
      me(ctx: IContext) {
        return { sub: ctx.user.findFirst('sub')?.value }
      }
    }
    void MeController

    it('never puts a store error in a response', async () => {
      const failure = new Error('redis exploded at 10.1.2.3:6379')
      const store = new FailingSessionStore(failure, [])
      const { cookie } = await signIn(makeHandler(store))

      const builder = createWebApplication({ adapter: adapter(), container: new CaffeineIoC() })
      builder
        .install(Authentication(auth => auth.addCookie(o => o.sessionSecret(SECRET).secure(false).sessionStore(store))))
        .use(authentication())
      await builder.bootstrap()
      const request = () => builder.request('/me', { headers: { cookie: `${SESSION}=${cookie}` } })

      // The same cookie signs in while the store answers, so what follows is the outage and nothing else.
      expect((await request()).status).toBe(200)

      store.failing.push('retrieve')
      const res = await request()

      expect(res.status).toBe(401)
      const body = await res.text()
      expect(body).not.toContain(failure.message)
      expect(body).not.toContain('10.1.2.3')
    })
  })
})

// A store's serializer is the deployment's, and a cookie may have been sealed before the session changed shape: a row
// with any field gone must be refused here, where the scheme fails closed, never on a later read of its claims.
describe('assertValidSession()', () => {
  function valid(): Record<string, unknown> & { identities: Array<Record<string, unknown>> } {
    return {
      authenticated: true,
      issuingScheme: 'Google',
      identities: [
        {
          authenticationType: 'Google',
          authenticated: true,
          roleClaimType: 'roles',
          claims: [{ type: 'sub', value: SUBJECT, issuer: 'https://accounts.google.com' }],
        },
      ],
    }
  }

  function withIdentity(fields: Record<string, unknown>): unknown {
    const session = valid()
    session.identities[0] = { ...session.identities[0], ...fields }
    return session
  }

  function withClaim(fields: Record<string, unknown>): unknown {
    const claim = { type: 'sub', value: SUBJECT, issuer: 'https://accounts.google.com', ...fields }
    return withIdentity({ claims: [claim] })
  }

  it('accepts a well-formed session', () => {
    expect(() => assertValidSession(valid())).not.toThrow()
  })

  it.each<[string, unknown]>([
    ['is null', null],
    ['is not an object', 'session'],
    ['has no identities', { ...valid(), identities: undefined }],
    ['has an empty identities array', { ...valid(), identities: [] }],
    ['has a null identity', { ...valid(), identities: [null] }],
    ['has an identity with an empty authenticationType', withIdentity({ authenticationType: '' })],
    ['has an identity with no roleClaimType', withIdentity({ roleClaimType: undefined })],
    ['has an identity whose authenticated is not a boolean', withIdentity({ authenticated: 'true' })],
    // An empty string iterates as no claims: only the array check refuses it.
    ['has an identity whose claims are not an array', withIdentity({ claims: '' })],
    ['has a claim with no type', withClaim({ type: undefined })],
    ['has a claim whose issuer is not a string', withClaim({ issuer: 1 })],
  ])('refuses a session that %s', (_, value) => {
    expect(() => assertValidSession(value)).toThrow(TypeError)
  })
})
