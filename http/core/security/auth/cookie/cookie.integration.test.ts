import { CaffeineIoC, DeferredCtor, Scopes, token } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { describe, it, expect, beforeAll, vi } from 'vitest'

import { createWebApplication } from '../../../../application.js'
import { authentication } from '../../../../core/security/security.js'
import {
  type AnyRouter,
  Authorize,
  AuthenticationService,
  AuthenticationTicket,
  Claim,
  type IContext,
  Identity,
  Controller,
  type CookieAuthenticationOptionsBuilder,
  type CookieBuilder,
  type CredentialUser,
  CredentialsService,
  Get,
  PasswordHasher,
  Post,
  Principal,
  type PrincipalValidator,
  Args,
  RememberMeTokenStore,
  ScryptPasswordHasher,
  type SeriesTokenRecord,
  type SeriesTokenRotation,
  UserProvider,
  $p,
  Authentication,
  Router,
} from '../../../../index.js'
import { adapter } from '../../../../platform/adapter.testkit.js'

const SECRET = 'session-secret-that-is-at-least-32-bytes!'
let ALICE_HASH = ''

function alice(): CredentialUser {
  return {
    id: 'alice',
    securityStamp: 'stamp-alice',
    passwordHash: ALICE_HASH,
    claims: [new Claim('roles', 'admin', '')],
  }
}

/** Whether the account was deleted while its remember-me credential lives on. */
let aliceDeleted = false

class TestUserProvider extends UserProvider {
  findByIdentifier(identifier: string): CredentialUser | null {
    return identifier === 'alice' && !aliceDeleted ? alice() : null
  }

  override findById(id: string): CredentialUser | null {
    return id === 'alice' && !aliceDeleted ? alice() : null
  }
}

class InMemoryRememberStore implements RememberMeTokenStore {
  readonly records = new Map<string, SeriesTokenRecord>()
  rotations = 0
  create(record: SeriesTokenRecord): void {
    this.records.set(record.series, { ...record })
  }
  findBySeries(series: string): SeriesTokenRecord | null {
    const r = this.records.get(series)
    return r === undefined ? null : { ...r }
  }
  rotate(series: string, expectedTokenHash: string, rotation: SeriesTokenRotation): boolean {
    const r = this.records.get(series)
    if (r === undefined || r.tokenHash !== expectedTokenHash) {
      return false
    }

    this.rotations++
    Object.assign(r, rotation)
    return true
  }

  remove(series: string): void {
    this.records.delete(series)
  }
  removeBySubject(subject: string): void {
    for (const [k, v] of this.records) {
      if (v.subject === subject) {
        this.records.delete(k)
      }
    }
  }
}

interface LoginDto {
  email: string
  password: string
  rememberMe?: boolean
}

@Controller('/auth', [CredentialsService, AuthenticationService])
class SessionController {
  constructor(
    private readonly creds: CredentialsService,
    private readonly auth: AuthenticationService,
  ) {}

  @Args([$p.body(), $p.context()])
  @Post('/login')
  async login(dto: LoginDto, ctx: IContext) {
    const user = await this.creds.attempt(dto.email, dto.password)
    if (!user) {
      ctx.status(401)
      return { ok: false }
    }
    await this.auth.persist(ctx, 'Cookie', new AuthenticationTicket(user, 'Cookie', { isPersistent: dto.rememberMe }))
    return { ok: true }
  }

  @Args([$p.context()])
  @Post('/logout')
  async logout(ctx: IContext) {
    await this.auth.revoke(ctx, 'Cookie')
    return { ok: true }
  }
}

@Authorize()
@Controller('/me')
class MeController {
  @Args([$p.context()])
  @Get('/')
  me(ctx: IContext) {
    return { sub: ctx.user.findFirst('sub')?.value, admin: ctx.user.isInRole('admin') }
  }
}
/** Names the scheme that already protects it, so that a request asks for that scheme twice. */
@Authorize({ schemes: ['Cookie'] })
@Controller('/scoped-me')
class SchemeScopedMeController {
  @Args([$p.context()])
  @Get('/')
  me(ctx: IContext) {
    return { sub: ctx.user.findFirst('sub')?.value }
  }
}
void [SessionController, MeController, SchemeScopedMeController]

async function buildApp(cookies?: (k: CookieBuilder) => void) {
  const container = new CaffeineIoC()
  container.bind(TestUserProvider, t => t.toSelf().extends())
  // Fast hasher keeps the test snappy; overrides the default ScryptPasswordHasher from addCredentials.
  container.bind(PasswordHasher, t => t.toValue(new ScryptPasswordHasher({ N: 1024 })))
  const builder = createWebApplication({ adapter: adapter(), container })
  if (cookies !== undefined) {
    builder.cookie(cookies)
  }
  builder
    .install(Authentication(auth => auth.addCookie(o => o.sessionSecret(SECRET).secure(false)).addCredentials()))
    .use(authentication())
  const app = builder
  await app.bootstrap()
  return app
}

function sessionCookie(setCookie: string | null): string {
  const m = /caf\.session=([^;]+)/.exec(setCookie ?? '')
  if (!m) {
    throw new Error(`no session cookie in Set-Cookie: ${setCookie}`)
  }
  return `caf.session=${m[1]}`
}

async function login(app: Awaited<ReturnType<typeof buildApp>>, dto: LoginDto) {
  return app.request('/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(dto),
  })
}

beforeAll(async () => {
  ALICE_HASH = await new ScryptPasswordHasher({ N: 1024 }).hash('s3cret')
})

describe('cookie session login (application)', () => {
  it('logs in, authenticates the follow-up request via the cookie, exposes ctx.user', async () => {
    const app = await buildApp()

    const res = await login(app, { email: 'alice', password: 's3cret' })
    expect(res.status).toBe(200)
    const cookie = sessionCookie(res.headers.get('set-cookie'))

    const me = await app.request('/me', { headers: { cookie } })
    expect(me.status).toBe(200)
    const body = (await me.json()) as Record<string, unknown>
    expect(body.sub).toBe('alice')
    expect(body.admin).toBe(true)
  })

  // What the application sets for its own cookies stays off the session cookie: signed, it would be read back as
  // false and nobody would stay signed in; with a domain, it would reach every subdomain.
  it("keeps the application's cookie defaults off the session cookie", async () => {
    const app = await buildApp(k =>
      k
        .secret('an-application-cookie-secret-of-32-chars')
        .parseOptions({ signed: true, domain: 'example.com', partitioned: true, secure: true, priority: 'high' }),
    )

    const res = await login(app, { email: 'alice', password: 's3cret' })
    const line = res.headers.getSetCookie().find(set => set.startsWith('caf.session='))!

    expect(line).not.toMatch(/Domain=|Partitioned|Priority=|; Secure/)
    expect((await app.request('/me', { headers: { cookie: sessionCookie(line) } })).status).toBe(200)
  })

  // The value is not an attribute: every cookie a request carries is read through the server's `decode`, so the
  // session cookie goes out through its `encode`. Written past it, the session would be decoded into garbage.
  it("writes the session cookie through the application's encoder, which its decoder reads back", async () => {
    const reverse = (value: string) => value.split('').reverse().join('')
    const app = await buildApp(k => k.parseOptions({ encode: reverse, decode: reverse }))

    const res = await login(app, { email: 'alice', password: 's3cret' })
    const line = res.headers.getSetCookie().find(set => set.startsWith('caf.session='))!

    expect((await app.request('/me', { headers: { cookie: sessionCookie(line) } })).status).toBe(200)
  })

  it('rejects the protected route without a session cookie', async () => {
    const app = await buildApp()
    const me = await app.request('/me')
    expect(me.status).toBe(401)
  })

  it('returns 401 for wrong credentials and sets no session cookie', async () => {
    const app = await buildApp()
    const res = await login(app, { email: 'alice', password: 'wrong' })
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie') ?? '').not.toContain('caf.session=')
  })

  it('logout clears the cookie so the protected route rejects again', async () => {
    const app = await buildApp()

    const res = await login(app, { email: 'alice', password: 's3cret' })
    const cookie = sessionCookie(res.headers.get('set-cookie'))

    const out = await app.request('/auth/logout', { method: 'POST', headers: { cookie } })
    expect(out.status).toBe(200)
    // The cleared cookie has an empty/expired value; the protected route no longer authenticates.
    const cleared = out.headers.get('set-cookie') ?? ''
    expect(cleared).toContain('caf.session=')
    const me = await app.request('/me', { headers: { cookie: 'caf.session=' } })
    expect(me.status).toBe(401)
  })

  describe('remember-me', () => {
    it('issues a persistent cookie (Max-Age) when rememberMe is true', async () => {
      const app = await buildApp()
      const res = await login(app, { email: 'alice', password: 's3cret', rememberMe: true })
      expect(res.headers.get('set-cookie')).toContain('Max-Age=')
    })

    it('issues a session cookie (no Max-Age) when rememberMe is absent', async () => {
      const app = await buildApp()
      const res = await login(app, { email: 'alice', password: 's3cret' })
      expect(res.headers.get('set-cookie')).not.toContain('Max-Age=')
    })
  })
})

// ---------------------------------------------------------------------------
// Durable, server-side-revocable remember-me (series + token)
// ---------------------------------------------------------------------------

async function buildDurableApp(graceSeconds?: number) {
  const container = new CaffeineIoC()
  container.bind(TestUserProvider, t => t.toSelf().extends())
  container.bind(RememberMeTokenStore, t => t.toClass(InMemoryRememberStore))
  container.bind(PasswordHasher, t => t.toValue(new ScryptPasswordHasher({ N: 1024 })))
  const builder = createWebApplication({ adapter: adapter(), container })
  builder
    .install(
      Authentication(auth =>
        auth
          .addCookie(o => {
            o.sessionSecret(SECRET).secure(false).rememberMe()
            if (graceSeconds !== undefined) {
              o.rememberMeRotationGrace(graceSeconds * Second)
            }
          })
          .addCredentials(),
      ),
    )
    .use(authentication())
  const app = builder
  await app.bootstrap()
  return { app, store: app.container.get(RememberMeTokenStore) as InMemoryRememberStore }
}

function cookiesFrom(res: Awaited<ReturnType<typeof login>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const c of res.headers.getSetCookie()) {
    const m = /^([^=]+)=([^;]+)/.exec(c)
    if (m) {
      out[m[1]] = m[2]
    }
  }
  return out
}

/** The `Set-Cookie` line that clears `name`, if the response carries one. */
function cleared(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find(line => line.startsWith(`${name}=;`))
}

describe('durable remember-me (server-side revocable)', () => {
  it('refreshes a session from the remember cookie after the session cookie is gone', async () => {
    const { app, store } = await buildDurableApp()

    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))
    expect(c['caf.remember']).toBeDefined()
    expect(store.records.size).toBe(1)

    // Only the remember cookie — the session cookie is "expired"/absent.
    const me = await app.request('/me', { headers: { cookie: `caf.remember=${c['caf.remember']}` } })
    expect(me.status).toBe(200)
    expect(((await me.json()) as Record<string, unknown>).admin).toBe(true)

    // The token was rotated: a fresh remember cookie, different value.
    const rotated = cookiesFrom(me)['caf.remember']
    expect(rotated).toBeDefined()
    expect(rotated).not.toBe(c['caf.remember'])
  })

  it('server-side revoke (removeBySubject) kills the remember credential', async () => {
    const { app, store } = await buildDurableApp()
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))

    store.removeBySubject('alice')

    const me = await app.request('/me', { headers: { cookie: `caf.remember=${c['caf.remember']}` } })
    expect(me.status).toBe(401)
  })

  it('detects theft: replaying a pre-rotation token invalidates the series', async () => {
    // Grace disabled — strict single-use, which is what a deployment that would rather sign a user out
    // than tolerate any replay window configures.
    const { app } = await buildDurableApp(0)
    const original = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))[
      'caf.remember'
    ]

    // First use rotates the token.
    const first = await app.request('/me', { headers: { cookie: `caf.remember=${original}` } })
    expect(first.status).toBe(200)
    const rotated = cookiesFrom(first)['caf.remember']

    // Replaying the original (now stale) token is a theft signal → 401 and the series is nuked.
    const replay = await app.request('/me', { headers: { cookie: `caf.remember=${original}` } })
    expect(replay.status).toBe(401)

    // Even the rotated token no longer works once the series is invalidated.
    const after = await app.request('/me', { headers: { cookie: `caf.remember=${rotated}` } })
    expect(after.status).toBe(401)
  })

  it('survives a route that authenticates twice in one request', async () => {
    // `/scoped-me` names the scheme it is already protected by, so the request authenticates twice: once
    // at the controller scope for the default scheme, once more at the route for the named one. Each
    // authenticate rotates the remember token, and cookie reads come from the *request*, so the second
    // call used to replay the token the first had just spent — self-inflicted theft detection that signed
    // the user out. The per-request memo in AuthenticationService is what collapses this to one call.
    const { app, store } = await buildDurableApp(0)
    const remember = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))[
      'caf.remember'
    ]

    const res = await app.request('/scoped-me', { headers: { cookie: `caf.remember=${remember}` } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as Record<string, unknown>).sub).toBe('alice')

    // One rotation, not two — and the series is still alive.
    expect(store.rotations).toBe(1)
    expect(store.records.size).toBe(1)

    const rotated = cookiesFrom(res)['caf.remember']
    expect(rotated).toBeDefined()
    const after = await app.request('/scoped-me', { headers: { cookie: `caf.remember=${rotated}` } })
    expect(after.status).toBe(200)
  })

  it('tolerates a just-rotated token inside the grace window without rotating again', async () => {
    // The parallel-request case: a browser fires several requests carrying the same remember cookie, one
    // of them rotates, and the rest arrive holding a token that is already superseded. Treating those as
    // theft would sign the user out every time a session expired mid-page-load.
    const { app, store } = await buildDurableApp()
    const original = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))[
      'caf.remember'
    ]

    const first = await app.request('/me', { headers: { cookie: `caf.remember=${original}` } })
    expect(first.status).toBe(200)
    const rotated = cookiesFrom(first)['caf.remember']

    const raced = await app.request('/me', { headers: { cookie: `caf.remember=${original}` } })
    expect(raced.status).toBe(200)

    // The racer must not spend a second token on the winner's behalf: no new remember cookie, and the
    // record still holds exactly what the winner rotated to.
    expect(cookiesFrom(raced)['caf.remember']).toBeUndefined()
    expect(store.records.size).toBe(1)

    // The winner's token is still the live one.
    const after = await app.request('/me', { headers: { cookie: `caf.remember=${rotated}` } })
    expect(after.status).toBe(200)
  })

  it('treats a superseded token as theft once the grace window has passed', async () => {
    const { app } = await buildDurableApp()
    const original = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))[
      'caf.remember'
    ]

    const first = await app.request('/me', { headers: { cookie: `caf.remember=${original}` } })
    expect(first.status).toBe(200)
    const rotated = cookiesFrom(first)['caf.remember']

    // Only Date is faked: timers stay real so the server's own async work is unaffected.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 61_000)

      const replay = await app.request('/me', { headers: { cookie: `caf.remember=${original}` } })
      expect(replay.status).toBe(401)

      const after = await app.request('/me', { headers: { cookie: `caf.remember=${rotated}` } })
      expect(after.status).toBe(401)
    } finally {
      vi.useRealTimers()
    }
  })

  // The credential is good for thirty days and says nothing about the account, which is looked up again each
  // time. An account deleted in between is not signed back in by a cookie issued while it existed.
  it('does not remember back in a user who no longer exists, and revokes the credential', async () => {
    const { app, store } = await buildDurableApp()
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))

    aliceDeleted = true
    try {
      const me = await app.request('/me', { headers: { cookie: `caf.remember=${c['caf.remember']}` } })

      expect(me.status).toBe(401)
      expect(store.records.size).toBe(0)
      expect(cleared(me, 'caf.remember')).toBeDefined()
      expect(cookiesFrom(me)['caf.session']).toBeUndefined()
    } finally {
      aliceDeleted = false
    }
  })

  // Two requests present the same token and the store lets one of them rotate. With no grace window the other
  // has spent a token that was already spent, which is what a stolen copy looks like: nobody keeps the series.
  it('takes a rotation lost to another request, outside any grace, for a replay', async () => {
    const { app, store } = await buildDurableApp(0)
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))

    // The other request wins between this one's read and its swap.
    store.rotate = (series: string) => {
      Object.assign(store.records.get(series)!, { tokenHash: 'rotated-by-the-other-request' })
      return false
    }

    const me = await app.request('/me', { headers: { cookie: `caf.remember=${c['caf.remember']}` } })

    expect(me.status).toBe(401)
    expect(store.records.size).toBe(0)
    expect(cleared(me, 'caf.remember')).toBeDefined()
    expect(cookiesFrom(me)['caf.session']).toBeUndefined()
  })

  // Signing out is about the browser that asked. One that holds no remember-me cookie has no series to revoke,
  // and the credential another browser of the same user holds is not its to take away.
  it('signs out a browser that holds no remember-me cookie without touching the series of another', async () => {
    const { app, store } = await buildDurableApp()
    await login(app, { email: 'alice', password: 's3cret', rememberMe: true })
    const here = cookiesFrom(await login(app, { email: 'alice', password: 's3cret' }))

    const out = await app.request('/auth/logout', {
      method: 'POST',
      headers: { cookie: `caf.session=${here['caf.session']}` },
    })

    expect(out.status).toBe(200)
    expect(cleared(out, 'caf.session')).toBeDefined()
    expect(store.records.size).toBe(1)
  })
})

/** Behind a gateway that forwards `/api/...`, every URL a cookie sign-in sends the browser to carries the base path. */
describe('cookie sign-in under a base path', () => {
  const NAVIGATION = { 'sec-fetch-mode': 'navigate' }

  async function buildBasedApp(cookie: (o: CookieAuthenticationOptionsBuilder) => void = () => {}) {
    const container = new CaffeineIoC()
    container.bind(TestUserProvider, t => t.toSelf().extends())
    container.bind(PasswordHasher, t => t.toValue(new ScryptPasswordHasher({ N: 1024 })))
    const app = createWebApplication({ adapter: adapter(), container })
      .basePath('/api')
      .install(
        Authentication(auth =>
          auth
            .addCookie(o => {
              o.sessionSecret(SECRET).secure(false).loginPath('/login').accessDeniedPath('/denied')
              cookie(o)
            })
            .addCredentials(),
        ),
      )
      .use(authentication())
      .mount(
        new Router('/audit').authorize({ roles: ['auditor'] }).get('/', () => ({ audited: true })),
        // A catch-all, as a single-page application's shell is: it is what `/api//evil.example` reaches.
        new Router().authorize().get('/*', () => ({ shell: true })),
      )
    await app.bootstrap()
    return app
  }

  async function signIn(app: Awaited<ReturnType<typeof buildBasedApp>>): Promise<string> {
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice', password: 's3cret' }),
    })
    expect(res.status).toBe(200)
    return sessionCookie(res.headers.get('set-cookie'))
  }

  it('sends a navigation to a protected route to the login path under the base, and back', async () => {
    const app = await buildBasedApp()
    const res = await app.request('/api/me?tab=1', { headers: NAVIGATION })

    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/api/login?returnUrl=%2Fapi%2Fme%3Ftab%3D1')
    await app.close()
  })

  it('sends a request that came without the base back without it', async () => {
    const app = await buildBasedApp()
    const res = await app.request('/me', { headers: NAVIGATION })

    expect(res.headers.get('location')).toBe('/login?returnUrl=%2Fme')
    await app.close()
  })

  it('answers a script with 401 and the login URL under the base', async () => {
    const app = await buildBasedApp()
    const res = await app.request('/api/me', { headers: { accept: 'application/json' } })

    expect(res.status).toBe(401)
    expect(res.headers.get('location')).toBe('/api/login?returnUrl=%2Fapi%2Fme')
    expect(await res.json()).toEqual({ error: 'authentication_required', loginURL: '/api/login?returnUrl=%2Fapi%2Fme' })
    await app.close()
  })

  it('echoes a doubled slash behind the base as a path here, and drops it without the base', async () => {
    const app = await buildBasedApp()

    const underBase = await app.request('/api//evil.example/pwn', { headers: NAVIGATION })
    expect(underBase.status).toBe(302)
    expect(underBase.headers.get('location')).toBe('/api/login?returnUrl=%2Fapi%2F%2Fevil.example%2Fpwn')

    const direct = await app.request('//evil.example/pwn', { headers: NAVIGATION })
    expect(direct.status).toBe(302)
    expect(direct.headers.get('location')).toBe('/login')
    await app.close()
  })

  // Behind one gateway, applications under other bases write their own `caf.session`: scoped to this base, the
  // browser keeps them apart instead of letting one overwrite another.
  it('scopes the session cookie to the base it was signed in under', async () => {
    const app = await buildBasedApp()
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice', password: 's3cret' }),
    })

    const session = res.headers.getSetCookie().find(cookie => cookie.startsWith('caf.session='))
    expect(session).toMatch(/;\s*Path=\/api(;|$)/i)
    await app.close()
  })

  // The base follows the request, for the cookie as for the redirects: a sign-in that came without the base is
  // answered without it, and its session is written where a request without the base sends it back.
  it('writes the session at "/" for a sign-in that came without the base', async () => {
    const app = await buildBasedApp()
    const res = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice', password: 's3cret' }),
    })

    const session = res.headers.getSetCookie().find(cookie => cookie.startsWith('caf.session='))
    expect(session).toMatch(/;\s*Path=\/(;|$)/i)
    await app.close()
  })

  // One session for both entries is what `path('/')` is for: it is written and cleared at the one path, whichever
  // entry signed in and whichever signs out. Cleared at another path, the browser would keep it.
  it('keeps one session for both entries with path("/"), signed in under the base and out without it', async () => {
    const app = await buildBasedApp(o => o.path('/'))
    const signedIn = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice', password: 's3cret' }),
    })
    const written = signedIn.headers.getSetCookie().find(cookie => cookie.startsWith('caf.session='))
    expect(written).toMatch(/;\s*Path=\/(;|$)/i)

    const signedOut = await app.request('/auth/logout', {
      method: 'POST',
      headers: { cookie: sessionCookie(written ?? null) },
    })
    const cleared = signedOut.headers.getSetCookie().find(cookie => cookie.startsWith('caf.session='))
    expect(cleared).toMatch(/;\s*Path=\/(;|$)/i)
    expect(cleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i)
    await app.close()
  })

  it('signs in under the base, and the session reaches the protected route under it', async () => {
    const app = await buildBasedApp()
    const cookie = await signIn(app)

    const res = await app.request('/api/me', { headers: { cookie } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ sub: 'alice', admin: true })
    await app.close()
  })

  it('sends a signed-in navigation it refuses to the access-denied path under the base', async () => {
    const app = await buildBasedApp()
    const cookie = await signIn(app)

    const res = await app.request('/api/audit', { headers: { ...NAVIGATION, cookie } })

    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/api/denied')
    await app.close()
  })
})

describe('validatePrincipal as a class', () => {
  class Revocations {
    readonly subjects = new Set<unknown>()
  }

  class SessionValidator implements PrincipalValidator {
    constructor(private readonly revocations: Revocations) {}

    validate(_ctx: IContext, principal: Principal): Principal | null {
      return this.revocations.subjects.has(principal.findFirst('sub')?.value) ? null : principal
    }
  }

  async function buildValidatedApp(
    bind: (container: CaffeineIoC) => void,
    cookie: (o: CookieAuthenticationOptionsBuilder) => void,
    ...routers: AnyRouter[]
  ) {
    const container = new CaffeineIoC()
    container.bind(TestUserProvider, t => t.toSelf().extends())
    container.bind(PasswordHasher, t => t.toValue(new ScryptPasswordHasher({ N: 1024 })))
    bind(container)
    const app = createWebApplication({ adapter: adapter(), container })
      .install(
        Authentication(auth =>
          auth
            .addCookie(o => {
              o.sessionSecret(SECRET).secure(false)
              cookie(o)
            })
            .addCredentials(),
        ),
      )
      .use(authentication())
    for (const router of routers) {
      app.mount(router)
    }
    await app.bootstrap()
    return app
  }

  const byToken = token<PrincipalValidator>('session-validator')

  it.each<[string, (container: CaffeineIoC) => void, (o: CookieAuthenticationOptionsBuilder) => void]>([
    [
      'its class',
      container => container.bind(SessionValidator, t => t.toSelf([Revocations])),
      o => o.validatePrincipal(SessionValidator),
    ],
    [
      'a token',
      container => container.bind(byToken, t => t.toClass(SessionValidator, [Revocations])),
      o => o.validatePrincipal(byToken),
    ],
    [
      'a deferred key',
      container => container.bind(SessionValidator, t => t.toSelf([Revocations])),
      o => o.validatePrincipal(new DeferredCtor(() => SessionValidator)),
    ],
  ])('ends the session a class refuses, given %s', async (_, bind, cookie) => {
    const revocations = new Revocations()
    const app = await buildValidatedApp(container => {
      container.bind(Revocations, t => t.toValue(revocations))
      bind(container)
    }, cookie)
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret' }))
    const headers = { cookie: `caf.session=${c['caf.session']}` }

    expect((await app.request('/me', { headers })).status).toBe(200)

    revocations.subjects.add('alice')
    const res = await app.request('/me', { headers })

    expect(res.status).toBe(401)
    expect(cleared(res, 'caf.session')).toBeDefined()
    await app.close()
  })

  it("gives a request-scoped validator its request, and the instance that request's handler sees", async () => {
    let stamps = 0
    const seen: Array<{ id: number; request: string | undefined }> = []

    class RequestStamp {
      readonly id = ++stamps
    }

    class StampValidator implements PrincipalValidator {
      constructor(private readonly stamp: RequestStamp) {}

      validate(ctx: IContext, principal: Principal): Principal {
        seen.push({ id: this.stamp.id, request: ctx.req.header('x-request') })
        return principal
      }
    }

    const router = new Router('/stamp').authorize()
    router
      .get('/')
      .inject(i => ({ stamp: i.provide(RequestStamp) }))
      .handler((_ctx, { stamp }) => ({ id: stamp.get().id }))
    const app = await buildValidatedApp(
      container => {
        container.bind(RequestStamp, t => t.toSelf().lifetime(Scopes.REQUEST))
        container.bind(StampValidator, t => t.toSelf([RequestStamp]).lifetime(Scopes.REQUEST))
      },
      o => o.validatePrincipal(StampValidator),
      router,
    )
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret' }))
    const stamp = async (request: string) => {
      const headers = { cookie: `caf.session=${c['caf.session']}`, 'x-request': request }
      return (await (await app.request('/stamp', { headers })).json()) as { id: number }
    }

    const first = await stamp('first')
    const second = await stamp('second')

    expect(seen).toEqual([
      { id: first.id, request: 'first' },
      { id: second.id, request: 'second' },
    ])
    expect(first.id).not.toBe(second.id)
    await app.close()
  })

  it('builds a transient validator for each request', async () => {
    const built = new Set<PrincipalValidator>()

    class TransientValidator implements PrincipalValidator {
      validate(_ctx: IContext, principal: Principal): Principal {
        built.add(this)
        return principal
      }
    }

    const app = await buildValidatedApp(
      container => container.bind(TransientValidator, t => t.toSelf().lifetime(Scopes.TRANSIENT)),
      o => o.validatePrincipal(TransientValidator),
    )
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret' }))
    const headers = { cookie: `caf.session=${c['caf.session']}` }

    expect((await app.request('/me', { headers })).status).toBe(200)
    expect((await app.request('/me', { headers })).status).toBe(200)

    expect(built.size).toBe(2)
    await app.close()
  })

  it('remembers a user back in until the class refuses them', async () => {
    const revocations = new Revocations()
    const app = await buildValidatedApp(
      container => {
        container.bind(Revocations, t => t.toValue(revocations))
        container.bind(SessionValidator, t => t.toSelf([Revocations]))
        container.bind(RememberMeTokenStore, t => t.toClass(InMemoryRememberStore))
      },
      o => o.rememberMe().validatePrincipal(SessionValidator),
    )
    const store = app.container.get(RememberMeTokenStore) as InMemoryRememberStore
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret', rememberMe: true }))
    expect(c['caf.remember']).toBeDefined()
    const restored = await app.request('/me', { headers: { cookie: `caf.remember=${c['caf.remember']}` } })
    expect(restored.status).toBe(200)
    expect(store.records.size).toBe(1)

    revocations.subjects.add('alice')
    const rotated = cookiesFrom(restored)['caf.remember']
    const res = await app.request('/me', { headers: { cookie: `caf.remember=${rotated}` } })

    expect(res.status).toBe(401)
    expect(store.records.size).toBe(0)
    await app.close()
  })

  it('gives the route the principal the class answers with, not the one of the session', async () => {
    class RefreshingValidator implements PrincipalValidator {
      async validate(): Promise<Principal> {
        return new Principal(true, new Identity('Cookie', true, [new Claim('sub', 'refreshed', '')]))
      }
    }

    const app = await buildValidatedApp(
      container => container.bind(RefreshingValidator, t => t.toSelf()),
      o => o.validatePrincipal(RefreshingValidator),
    )
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret' }))

    const res = await app.request('/me', { headers: { cookie: `caf.session=${c['caf.session']}` } })

    expect(await res.json()).toEqual({ sub: 'refreshed', admin: false })
    await app.close()
  })

  // A check that could not be made says nothing about the session: the user is not signed out for it.
  it.each<[string, () => PrincipalValidator]>([
    ['cannot decide', () => ({ validate: () => Promise.reject(new Error('the user store is down')) })],
    [
      'cannot be built',
      () => {
        throw new Error('the user store is down')
      },
    ],
  ])('fails the request and keeps the session while the validator %s', async (_, failing) => {
    let down = true
    const accepting: PrincipalValidator = { validate: (_ctx, principal) => principal }
    const app = await buildValidatedApp(
      container =>
        container.bind(byToken, t => t.toFunction(() => (down ? failing() : accepting)).lifetime(Scopes.TRANSIENT)),
      o => o.validatePrincipal(byToken),
    )
    const c = cookiesFrom(await login(app, { email: 'alice', password: 's3cret' }))
    const headers = { cookie: `caf.session=${c['caf.session']}` }

    const res = await app.request('/me', { headers })

    expect(res.status).toBe(500)
    expect(cleared(res, 'caf.session')).toBeUndefined()

    down = false
    expect((await app.request('/me', { headers })).status).toBe(200)
    await app.close()
  })
})
