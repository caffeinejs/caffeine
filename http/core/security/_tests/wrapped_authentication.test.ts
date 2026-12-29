import type { Logger } from '@caffeinejs/application/logger'
import { CaffeineIoC } from '@caffeinejs/di'
import { generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../../../application.js'
import type { IContext } from '../../../context.js'
import { Router } from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { BasicAuthenticationHandler } from '../auth/basic/basic.js'
import type { StoredCookieSession } from '../auth/cookie/cookie_session_store.js'
import { buildCredentialPrincipal, UserProvider, type CredentialUser } from '../auth/credentials/index.js'
import { ForwardAuthenticationHandler } from '../auth/forward/forward.js'
import { Authentication } from '../auth/index.js'
import { encodeState } from '../auth/internal/remote/state_store.js'
import { JWTAuthenticationHandler } from '../auth/jwt/jwt.js'
import { JWTAuthenticationOptionsBuilder } from '../auth/jwt/jwt_options.js'
import { OAuth2AuthenticationHandler } from '../auth/oauth/oauth.js'
import { OIDCAuthenticationHandler } from '../auth/oidc/oidc.js'
import { OpaqueTokenAuthenticationHandler } from '../auth/opaque/opaque.js'
import { AuthenticationSchemeProvider } from '../auth/scheme_provider.js'
import { AuthenticationService } from '../auth/service.js'
import { MemoryRememberMeTokenStore, wireSignIn } from '../auth/sign_in.testkit.js'
import { AuthenticateResult, AuthenticationTicket } from '../auth/ticket.js'
import { Authorization } from '../authz/authz.js'
import { AuthzRequirementHandler } from '../authz/policy.js'
import { authenticateAndAuthorize } from '../gate.js'
import { Claim, Identity, Principal } from '../identity.js'
import { authentication } from '../security.js'

/**
 * A scheme awaits between the calls it makes into the application: each must still be made inside the request. The wrapper
 * of these requests sets a variable while its call lasts, so nothing is carried across an `await`.
 */
let inside = false
let seen: Array<[what: string, inside: boolean]> = []

beforeEach(() => {
  seen = []
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function run<R>(fn: () => R): R {
  const before = inside
  inside = true
  try {
    return fn()
  } finally {
    inside = before
  }
}

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

function note<T>(what: string, value: T): Promise<T> {
  seen.push([what, inside])
  return tick().then(() => value)
}

function expectInside(...whats: string[]): void {
  expect(seen).toEqual(whats.map(what => [what, true]))
}

/** The context of a request inside {@link run}, that carries `cookies` and keeps those set on it. */
function requestWith(
  given: { cookies?: Record<string, string>; authorization?: string; query?: Record<string, string> } = {},
) {
  const jar: Record<string, string> = { ...given.cookies }
  const headers: Record<string, string | undefined> = {
    authorization: given.authorization,
    'sec-fetch-mode': 'navigate',
  }
  const ctx = {
    run,
    req: {
      url: '/me',
      basePath: '',
      cookie: (name?: string) => (name === undefined ? jar : jar[name]),
      query: (name: string) => given.query?.[name],
      header: (name: string) => headers[name],
    },
    signal: new AbortController().signal,
    cookie: (name: string, value: string) => {
      jar[name] = value
      return ctx
    },
    deleteCookie: (name: string) => {
      delete jar[name]
      return ctx
    },
    header: () => ctx,
    status: () => ctx,
    body: () => ctx,
    redirect: () => ctx,
  } as unknown as IContext
  return { ctx, jar }
}

const USER: CredentialUser = { id: 'u1', passwordHash: 'x', securityStamp: 'stamp-1', claims: [] }

class NotingUsers extends UserProvider {
  findByIdentifier(): null {
    return null
  }

  override findById(): Promise<CredentialUser> {
    return note('users.findById', USER)
  }

  override findByLogin(): Promise<CredentialUser> {
    return note('users.findByLogin', USER)
  }
}

class NotingRememberStore extends MemoryRememberMeTokenStore {
  override create(...args: Parameters<MemoryRememberMeTokenStore['create']>): never {
    super.create(...args)
    return note('remember.create', undefined) as never
  }

  override findBySeries(series: string): never {
    return note('remember.findBySeries', super.findBySeries(series)) as never
  }

  override rotate(...args: Parameters<MemoryRememberMeTokenStore['rotate']>): never {
    return note('remember.rotate', super.rotate(...args)) as never
  }

  override remove(series: string): never {
    super.remove(series)
    return note('remember.remove', undefined) as never
  }
}

const sessions = () => {
  const kept = new Map<string, StoredCookieSession>()
  return {
    store: (key: string, session: StoredCookieSession) => note('sessions.store', void kept.set(key, session)),
    retrieve: (key: string) => note('sessions.retrieve', kept.get(key)),
    remove: (key: string) => note('sessions.remove', void kept.delete(key)),
    removeBySubject: () => note('sessions.removeBySubject', undefined),
  }
}

const SECRET = 'a-very-long-secret-for-these-tests-only!!'
const signed = (claims: Record<string, unknown> = { sub: 'u1' }) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET))

function oauth(options: Partial<ConstructorParameters<typeof OAuth2AuthenticationHandler>[1]> = {}) {
  return new OAuth2AuthenticationHandler('Provider', {
    clientID: 'id',
    clientSecret: 'secret',
    sessionSecret: SECRET,
    callbackURL: 'https://app.example.com/auth/provider',
    authorizationEndpoint: 'https://provider.example.com/authorize',
    tokenEndpoint: 'https://provider.example.com/token',
    userInfoEndpoint: 'https://provider.example.com/me',
    stateCookieName: 'state',
    ...options,
  })
}

/** A request that comes back from the provider, which answers with a token and a user. */
async function callback() {
  vi.stubGlobal('fetch', async (url: string | URL) =>
    Response.json(
      String(url).endsWith('/token') ? { access_token: 'at', token_type: 'bearer' } : { id: 'p1', sub: 'p1' },
    ),
  )
  const state = await encodeState(
    {
      state: 'st',
      nonce: 'n',
      codeVerifier: 'cv',
      pkceMethod: 'S256',
      returnTo: '/me',
      scheme: 'Provider',
      issuer: 'https://provider.example.com',
    },
    SECRET,
    'Provider',
  )
  const request = requestWith({ cookies: { 'state.st': state }, query: { code: 'c', state: 'st' } })
  // Clears it in the browser, once answered: this request still carries it.
  request.ctx.deleteCookie = () => request.ctx
  return request
}

describe('what a scheme calls of the application, inside the request', () => {
  it('covers the key resolver, the claim mapper and the hook of a JWT', async () => {
    const handler = new JWTAuthenticationHandler(
      'Bearer',
      new JWTAuthenticationOptionsBuilder()
        .algorithm('HS256')
        .keyResolver(() => note('keyResolver', new TextEncoder().encode(SECRET)))
        .allowAnyIssuer()
        .allowAnyAudience()
        .claimMapper(() => {
          void note('claimMapper', undefined)
          return []
        })
        .onTokenValidated(() => note('onTokenValidated', undefined))
        .onFail(() => note('onFail', undefined))
        .build(),
    )
    const good = requestWith({ authorization: `Bearer ${await signed()}` })
    const bad = requestWith({ authorization: 'Bearer x.y.z' })

    expect((await run(() => handler.authenticate(good.ctx))).succeeded).toBe(true)
    expect((await run(() => handler.authenticate(bad.ctx))).succeeded).toBe(false)

    expectInside('keyResolver', 'claimMapper', 'onTokenValidated', 'onFail')
  })

  it('covers what validates Basic credentials, and the hook of those it refused', async () => {
    const handler = new BasicAuthenticationHandler('Basic', {
      validate: () => note('validate', null),
      onFail: () => note('onFail', undefined),
    })

    await run(() => handler.authenticate(requestWith({ authorization: `Basic ${btoa('ana:x')}` }).ctx))

    expectInside('validate', 'onFail')
  })

  it('covers the store and the hook of an opaque token', async () => {
    const handler = new OpaqueTokenAuthenticationHandler('Opaque', {
      store: Symbol('store') as never,
      onFail: () => note('onFail', undefined),
    })
    handler.setStore({ get: () => ({ validate: () => note('validate', null) }) })

    await run(() => handler.authenticate(requestWith({ authorization: 'Bearer token' }).ctx))

    expectInside('validate', 'onFail')
  })

  it('covers the stores, the users and the hooks of a cookie session', async () => {
    const strategy = oauth()
    const { cookie } = wireSignIn(strategy, {
      users: new NotingUsers(),
      remember: new NotingRememberStore(),
      cookie: b =>
        b
          .sessionStore(sessions())
          .validatePrincipal((_ctx, principal) => note('validatePrincipal', principal))
          .onFail(() => note('onFail', undefined)),
    })
    const { ctx, jar } = requestWith()
    const ticket = new AuthenticationTicket(buildCredentialPrincipal(USER, { scheme: 'Cookie' }), 'Cookie', {
      isPersistent: true,
    })

    await run(() => cookie.persist(ctx, ticket))
    expectInside('users.findById', 'sessions.store', 'remember.create')

    // Signing in again replaces the session and the credential.
    seen = []
    await run(() => cookie.persist(ctx, ticket))
    expectInside('users.findById', 'sessions.store', 'sessions.remove', 'remember.remove', 'remember.create')

    seen = []
    await run(() => cookie.authenticate(ctx))
    expectInside('sessions.retrieve', 'validatePrincipal')

    // With no session left, the credential signs the user in.
    seen = []
    delete jar['caf.session']
    await run(() => cookie.authenticate(ctx))
    expectInside('remember.findBySeries', 'users.findById', 'validatePrincipal', 'remember.rotate', 'sessions.store')

    seen = []
    await run(() => cookie.revoke(ctx))
    expectInside('sessions.remove', 'remember.remove')

    seen = []
    await run(() => cookie.authenticate(requestWith({ cookies: { 'caf.session': 'forged' } }).ctx))
    expectInside('onFail')
  })

  it('calls a session store that is frozen', async () => {
    const { cookie } = wireSignIn(oauth(), { cookie: b => b.sessionStore(Object.freeze(sessions())) })
    const { ctx } = requestWith()

    await run(() =>
      cookie.persist(ctx, new AuthenticationTicket(buildCredentialPrincipal(USER, { scheme: 'Cookie' }), 'Cookie')),
    )
    const result = await run(() => cookie.authenticate(ctx))

    expect(result.succeeded).toBe(true)
    expectInside('sessions.store', 'sessions.retrieve')
  })

  it('covers what a sign-in at a provider calls, going there and coming back', async () => {
    const strategy = oauth({
      localUsers: true,
      onChallenge: () => note('onChallenge', undefined),
      enrichUserInfo: info => note('enrichUserInfo', info),
      onTokenValidated: () => note('onTokenValidated', undefined),
      claimMapper: () => {
        void note('claimMapper', undefined)
        return []
      },
      onTicketReceived: () => note('onTicketReceived', undefined),
      onFail: () => note('onFail', undefined),
    })
    wireSignIn(strategy, { users: new NotingUsers() })

    await run(() => strategy.challenge(requestWith().ctx))
    expectInside('onChallenge')

    seen = []
    const { ctx } = await callback()
    await run(() => strategy.processCallback(ctx))
    expectInside('enrichUserInfo', 'onTokenValidated', 'claimMapper', 'users.findByLogin', 'onTicketReceived')

    seen = []
    const forged = requestWith({ query: { code: 'c', state: 'other' } })
    await expect(run(() => strategy.processCallback(forged.ctx))).rejects.toThrow()
    expectInside('onFail')
  })

  it("covers the resolver of an OpenID Connect provider's keys, and the keys it returned", async () => {
    const issuer = 'https://provider.example.com'
    const { privateKey, publicKey } = await generateKeyPair('RS256')
    const idToken = await new SignJWT({ sub: 'p1', nonce: 'n' })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(issuer)
      .setAudience('id')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey)
    const strategy = new OIDCAuthenticationHandler('Provider', {
      clientID: 'id',
      clientSecret: 'secret',
      sessionSecret: SECRET,
      callbackURL: 'https://app.example.com/auth/provider',
      issuer,
      authorizationEndpoint: `${issuer}/authorize`,
      tokenEndpoint: `${issuer}/token`,
      jwksURI: `${issuer}/jwks`,
      stateCookieName: 'state',
      jwksResolver: () => {
        void note('jwksResolver', undefined)
        return () => note('key', publicKey)
      },
      onTokenValidated: () => note('onTokenValidated', undefined),
      claimMapper: () => {
        void note('claimMapper', undefined)
        return []
      },
    })
    wireSignIn(strategy)
    const { ctx } = await callback()
    vi.stubGlobal('fetch', async () => Response.json({ id_token: idToken, access_token: 'at', token_type: 'bearer' }))

    await run(() => strategy.processCallback(ctx))

    expectInside('jwksResolver', 'key', 'onTokenValidated', 'claimMapper')
  })

  it('covers what the container builds for a scheme that has awaited', async () => {
    const strategy = oauth({ localUsers: true })
    const { cookie, service } = wireSignIn(strategy, {
      users: new NotingUsers(),
      remember: new NotingRememberStore(),
    })
    const built = <T>(what: string, value: T) => ({
      get: () => {
        void note(what, undefined)
        return value
      },
    })
    cookie.setRememberDeps(built('remember', new MemoryRememberMeTokenStore()), built('users', new NotingUsers()))
    strategy.setUserProvider(built('users', new NotingUsers()))
    strategy.setSignIn(service, 'Cookie', built('sign-in scheme', cookie))
    const { ctx, jar } = requestWith()
    const ticket = new AuthenticationTicket(buildCredentialPrincipal(USER, { scheme: 'Cookie' }), 'Cookie', {
      isPersistent: true,
    })

    await run(() => cookie.persist(ctx, ticket))
    expectInside('users', 'users.findById', 'remember')

    seen = []
    delete jar['caf.session']
    await run(() => cookie.authenticate(ctx))
    expectInside('remember', 'users', 'users.findById')

    seen = []
    await run(() => cookie.revoke(ctx))
    expectInside('remember')

    seen = []
    const back = await callback()
    await run(() => strategy.processCallback(back.ctx))
    expectInside('sign-in scheme', 'users', 'users.findByLogin')
  })

  it('covers what the container builds for a second scheme a route names, and for the one a selector chose', async () => {
    const handler = (name: string) => ({
      get: () => {
        void note(name, undefined)
        return {
          authenticate: () => tick().then(() => AuthenticateResult.none()),
          revoke: () => Promise.resolve(),
        } as never
      },
    })
    const schemes = new AuthenticationSchemeProvider(
      new Map([
        ['One', handler('One')],
        ['Two', handler('Two')],
      ]),
      { defaultAuthenticateScheme: 'One' },
    )
    const { ctx } = requestWith()
    const forward = new ForwardAuthenticationHandler(() => tick().then(() => 'One'))
    forward.setSchemeProvider(schemes)

    await run(() =>
      authenticateAndAuthorize(
        ctx,
        new AuthenticationService(schemes),
        'One',
        { schemes: ['One', 'Two'], allowAnonymous: false },
        undefined,
      ),
    )

    expectInside('One', 'Two')

    seen = []
    await run(() => forward.revoke(ctx))
    expectInside('One')
  })

  it('covers the log line about a sign-in at an OpenID Connect provider that failed', async () => {
    const logger = Object.assign(
      Object.fromEntries(['trace', 'debug', 'info', 'warn', 'fatal'].map(level => [level, () => undefined])),
      { error: () => void note('log', undefined), child: () => logger },
    ) as unknown as Logger
    const app = createWebApplication({
      adapter: adapter(),
      container: new CaffeineIoC({ decorators: false }),
      logger,
    } as never)
      .wrap(() => run)
      .install(
        Authentication(auth =>
          auth
            .addCookie(c => c.sessionSecret(SECRET))
            .addOIDC('Provider', o =>
              o
                .clientID('id')
                .clientSecret('secret')
                .sessionSecret(SECRET)
                .callbackURL('https://app.example.com/auth/provider')
                .issuer('https://provider.example.com')
                .authorizationEndpoint('https://provider.example.com/authorize')
                .tokenEndpoint('https://provider.example.com/token')
                .jwksURI('https://provider.example.com/jwks'),
            )
            .default('Cookie'),
        ),
      )
      .use(authentication())
    await app.bootstrap()

    const res = await app.request('/auth/provider?code=c&state=forged')
    await app.close()

    expect(res.status).toBe(400)
    expectInside('log')
  })

  it('covers the selector of a forwarding scheme, what it forwards to, and what maps the user', async () => {
    const user = new Principal(true, new Identity('Own', true, [new Claim('sub', 'u1', '')]))
    const own = {
      authenticate: () => note('authenticate', AuthenticateResult.success(new AuthenticationTicket(user, 'Own'))),
      challenge: () => note('challenge', undefined),
      forbid: () => note('forbid', undefined),
    }
    const forward = new ForwardAuthenticationHandler(() => note('selector', 'Own'))
    const schemes = new AuthenticationSchemeProvider(
      new Map([
        ['Forward', { get: () => forward }],
        ['Own', { get: () => own as never }],
      ]),
      { defaultAuthenticateScheme: 'Forward' },
    )
    const service = new AuthenticationService(schemes, { get: () => (_ctx, principal) => note('mapper', principal) })
    forward.setSchemeProvider(schemes)
    forward.setService(service)
    const { ctx } = requestWith()

    await run(() => service.authenticate(ctx, 'Forward'))
    await run(() => service.challenge(ctx, 'Forward'))
    await run(() => service.forbid(ctx, 'Forward'))

    expectInside('selector', 'authenticate', 'mapper', 'selector', 'challenge', 'selector', 'forbid')
  })
})

describe('what authorizes a request, inside it', () => {
  it('covers a requirement of the application after one that waited, and a second policy', async () => {
    class Quota extends AuthzRequirementHandler<{ kind: string }> {
      get kind(): string {
        return 'quota'
      }

      handle() {
        return note('quota', { ok: true as const })
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Quota, t => t.toSelf().extends(AuthzRequirementHandler))
    const app = createWebApplication({ adapter: adapter(), container, logger: false })
      .wrap(() => run)
      .install(
        Authentication(auth =>
          auth.addBasic(b => b.validate(() => new Principal(true, new Identity('Basic', true, [])))),
        ),
      )
      .install(
        Authorization(z =>
          z
            .addPolicy('first', p => p.requirement({ kind: 'quota' }).requirement({ kind: 'quota' }))
            .addPolicy('second', p => p.requirement({ kind: 'quota' })),
        ),
      )
      .use(authentication())
      .mount(
        new Router('/private')
          .authorize({ policy: 'first' })
          .get('/')
          .authorize({ policy: 'second' })
          .handler(() => 'ok'),
      )
    await app.bootstrap()

    const res = await app.request('/private', { headers: { authorization: `Basic ${btoa('ana:x')}` } })
    await app.close()

    expect(res.status).toBe(200)
    expectInside('quota', 'quota', 'quota')
  })
})

// What was to run inside it never does. It throws once, as the request does not call it again.
describe('what wraps the request throws', () => {
  const thrown = new Error('x')
  // On its first call, or on the first that comes after a wait.
  const failing = (when: 'at once' | 'after a wait') => {
    let threw = false
    return <R>(fn: () => R): R => {
      if (!threw && (when === 'at once' || !inside)) {
        threw = true
        throw thrown
      }
      return run(fn)
    }
  }
  const onFail = vi.fn()

  const opaque = new OpaqueTokenAuthenticationHandler('Opaque', { store: Symbol('store') as never, onFail })
  opaque.setStore({ get: () => ({ validate: () => null }) })

  it.each([
    [
      'Basic',
      failing('at once'),
      new BasicAuthenticationHandler('Basic', { validate: () => null, onFail }),
      () => requestWith({ authorization: `Basic ${btoa('ana:x')}` }),
    ],
    ['an opaque token', failing('at once'), opaque, () => requestWith({ authorization: 'Bearer token' })],
    [
      'a JWT',
      failing('after a wait'),
      new JWTAuthenticationHandler(
        'Bearer',
        new JWTAuthenticationOptionsBuilder()
          .algorithm('HS256')
          .secret(SECRET)
          .allowAnyIssuer()
          .allowAnyAudience()
          .onFail(onFail)
          .build(),
      ),
      async () => requestWith({ authorization: `Bearer ${await signed()}` }),
    ],
  ])('and %s is not refused for it: the request fails', async (_name, wrapper, handler, request) => {
    const { ctx } = await request()
    Object.assign(ctx, { run: wrapper })

    await expect(run(() => handler.authenticate(ctx))).rejects.toBe(thrown)

    expect(onFail).not.toHaveBeenCalled()
  })

  it('and a cookie session is not refused for it: the request fails', async () => {
    const { cookie } = wireSignIn(oauth(), { cookie: b => b.sessionStore(sessions()).onFail(onFail) })
    const { ctx } = requestWith()
    await run(() =>
      cookie.persist(ctx, new AuthenticationTicket(buildCredentialPrincipal(USER, { scheme: 'Cookie' }), 'Cookie')),
    )
    Object.assign(ctx, { run: failing('after a wait') })

    await expect(run(() => cookie.authenticate(ctx))).rejects.toBe(thrown)

    expect(onFail).not.toHaveBeenCalled()
  })

  it('and a route open to anyone does not run without a user', async () => {
    let armed = false
    const handler = vi.fn(() => 'ok')
    const app = createWebApplication({
      adapter: adapter(),
      container: new CaffeineIoC({ decorators: false }),
      logger: false,
    } as never)
      .wrap(() => next => {
        if (armed) {
          armed = false
          throw thrown
        }
        return next()
      })
      .install(
        Authentication(auth =>
          auth.addJWTBearer(j =>
            j
              .algorithm('HS256')
              .allowAnyIssuer()
              .allowAnyAudience()
              .keyResolver(() => {
                armed = true
                return new TextEncoder().encode(SECRET)
              }),
          ),
        ),
      )
      .use(authentication())
      .mount(new Router('/open').get('/').handler(handler))
    await app.bootstrap()

    const res = await app.request('/open', { headers: { authorization: `Bearer ${await signed()}` } })
    await app.close()

    expect(res.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })
})
