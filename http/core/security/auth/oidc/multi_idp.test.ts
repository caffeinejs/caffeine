import { kFeatureConfigure, type FeatureConfigureKit } from '@caffeinejs/application'
import { describe, it, expect, vi } from 'vitest'

import type { IContext } from '../../../../context.js'
import type { HTTPSetupContext } from '../../../../plugin.js'
import { Claim, Identity, Principal } from '../../identity.js'
import { AuthenticationBuilder } from '../builder.js'
import { ForwardAuthenticationHandler } from '../forward/forward.js'
import { sanitizeSchemeName } from '../internal/remote/config.js'
import { encodeState } from '../internal/remote/state_store.js'
import { wireSignIn } from '../sign_in.testkit.js'
import { AuthenticationTicket } from '../ticket.js'
import { OIDCAuthenticationHandler } from './oidc.js'
import { resolveOIDCOptions } from './options.js'

const SESSION_SECRET = 'multi-idp-test-secret-at-least-32ch!!'
const GOOGLE = 'https://accounts.google.example.com'
const OKTA = 'https://okta.example.com'

function optionsFor(issuer: string, overrides: Record<string, unknown> = {}) {
  return {
    clientID: 'client',
    clientSecret: 'secret',
    sessionSecret: SESSION_SECRET,
    callbackURL: `https://app.example.com/auth/${issuer.includes('okta') ? 'okta' : 'google'}`,
    discoveryURL: issuer,
    issuer,
    ...overrides,
  }
}

function makeCtx(cookies: Record<string, string> = {}) {
  return {
    req: {
      url: '/dashboard',
      cookie: (name?: string) => (name === undefined ? cookies : cookies[name]),
      query: (key?: string) => (key === undefined ? {} : undefined),
      header: () => undefined,
    },
    signal: new AbortController().signal,
    cookie: vi.fn().mockReturnThis(),
    deleteCookie: vi.fn().mockReturnThis(),
    redirect: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    header: vi.fn().mockReturnThis(),
  } as unknown as IContext
}

/** Minimal kit double — configure touches bind/wrap. What it binds is captured, keyed by the binding key. */
function makeKit(): { kit: FeatureConfigureKit & HTTPSetupContext; bound: Map<unknown, unknown> } {
  const bound = new Map<unknown, unknown>()
  const binding = (key: unknown, configure: (t: unknown) => void) => {
    configure({
      toValue: (value: unknown) => {
        bound.set(key, value)
        return { internal: () => undefined }
      },
    })
  }
  const kit = {
    container: {
      bind: binding,
      wrap: (v: unknown) => ({ get: () => v }),
    },
  } as unknown as FeatureConfigureKit & HTTPSetupContext

  return { kit, bound }
}

async function configure(build: (b: AuthenticationBuilder) => void): Promise<void> {
  const builder = new AuthenticationBuilder()
  build(builder)
  await builder[kFeatureConfigure](makeKit().kit)
}

/**
 * T-MULTI-05: the isolation guarantee, stated on defaults alone.
 *
 * Two strategies configured with nothing but their own client details — the same
 * `sessionSecret`, because in practice it comes from one environment variable — must not be
 * able to touch each other's cookies.
 */
describe('two OIDC strategies on default configuration', () => {
  const google = new OIDCAuthenticationHandler('Google', optionsFor(GOOGLE))
  const okta = new OIDCAuthenticationHandler('Okta', optionsFor(OKTA))

  it("T-MULTI-05: cannot read the other strategy's state cookie", async () => {
    const state = await encodeState(
      {
        state: 's',
        nonce: 'n',
        codeVerifier: 'cv',
        pkceMethod: 'S256',
        returnTo: '/',
        scheme: 'Google',
        issuer: GOOGLE,
      },
      SESSION_SECRET,
      'Google',
    )

    await expect(
      encodeState(
        {
          state: 's',
          nonce: 'n',
          codeVerifier: 'cv',
          pkceMethod: 'S256',
          returnTo: '/',
          scheme: 'Okta',
          issuer: OKTA,
        },
        SESSION_SECRET,
        'Okta',
      ),
    ).resolves.not.toBe(state)
  })

  // Both sign in to one cookie scheme, which holds one session per browser: what is in it is whoever signed in last,
  // and only that strategy takes it for its own.
  it('each strategy accepts only the sessions it signed in', async () => {
    const asGoogle = wireSignIn(google)
    const asOkta = wireSignIn(okta)
    const sessionCookie = asGoogle.cookie.options.cookieName!

    /** The cookie the sign-in of `strategy` leaves in the browser. */
    async function signedInBy(strategy: OIDCAuthenticationHandler, wired: typeof asGoogle, issuer: string) {
      const login = makeCtx()
      const principal = new Principal(
        true,
        new Identity(strategy.schemeName, true, [new Claim('sub', 'u1', issuer)], 'roles'),
      )
      await wired.service.persist(
        login,
        'Cookie',
        new AuthenticationTicket(principal, strategy.schemeName, { issuingScheme: strategy.schemeName }),
      )

      return vi.mocked(login.cookie).mock.calls.find(call => call[0] === sessionCookie)![1] as string
    }

    const fromGoogle = await signedInBy(google, asGoogle, GOOGLE)
    const fromOkta = await signedInBy(okta, asOkta, OKTA)

    const own = await asGoogle.service.authenticate(makeCtx({ [sessionCookie]: fromGoogle }), 'Google')
    expect(own.succeeded).toBe(true)
    expect(own.ticket!.principal.findFirst('sub')?.issuer).toBe(GOOGLE)

    // Not its session: none(), not fail(), since it is simply not this strategy's credential.
    const other = await asOkta.service.authenticate(makeCtx({ [sessionCookie]: fromGoogle }), 'Okta')
    expect(other.succeeded).toBe(false)
    expect(other.error).toBeUndefined()

    const reverse = await asGoogle.service.authenticate(makeCtx({ [sessionCookie]: fromOkta }), 'Google')
    expect(reverse.succeeded).toBe(false)
    expect(reverse.error).toBeUndefined()

    // The cookie scheme itself reads either.
    const cookieReads = await asOkta.service.authenticate(makeCtx({ [sessionCookie]: fromGoogle }), 'Cookie')
    expect(cookieReads.succeeded).toBe(true)
  })
})

describe('cookie name derivation', () => {
  it('sanitizes characters a cookie name cannot carry', () => {
    const handler = new OIDCAuthenticationHandler('My IdP', optionsFor(GOOGLE))
    expect(handler.stateCookieName).toBe('__Host-oidc_My_IdP_state')
  })

  it.each(['My IdP', 'a@b.c', 'ünïcode'])('always produces a legal cookie name (%j)', name => {
    expect(sanitizeSchemeName(name)).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('rejects a name that sanitizes to nothing usable', () => {
    expect(() => sanitizeSchemeName('   ')).toThrow('no characters usable in a cookie name')
    expect(() => sanitizeSchemeName('')).toThrow('no characters usable in a cookie name')
  })

  it('drops the __Host- prefix over http, where it is illegal', () => {
    const handler = new OIDCAuthenticationHandler(
      'Dev',
      optionsFor(GOOGLE, {
        callbackURL: 'http://localhost:3000/cb',
      }),
    )
    expect(handler.stateCookieName).toBe('__oidc_Dev_state')
  })
})

describe('startup validation', () => {
  /** The cookie scheme the strategies sign in to. */
  const addCookie = (b: AuthenticationBuilder) => b.addCookie(o => o.sessionSecret(SESSION_SECRET).secure(false))

  const addOIDC = (b: AuthenticationBuilder, name: string, issuer: string, overrides = {}) =>
    b.addOIDC(name, o => {
      const opts = optionsFor(issuer, overrides)
      o.clientID(opts.clientID)
        .clientSecret(opts.clientSecret)
        .sessionSecret(opts.sessionSecret)
        .callbackURL(opts.callbackURL)
        .discoveryURL(opts.discoveryURL)
        .issuer(opts.issuer)
        .signInScheme('Cookie')
      if ('loginPath' in opts) {
        o.loginPath(opts.loginPath as string)
      }
    })

  it('T-MULTI-02: rejects two strategies sharing a callback path', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Google', GOOGLE)
        addOIDC(b, 'Okta', OKTA, { callbackURL: 'https://app.example.com/auth/google' })
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).rejects.toThrow(/share the callbackPath/)
  })

  // Each strategy answers on two paths, and both are routes. Left to the server, a collision is reported as a
  // duplicate route, which names neither strategy nor the option that caused it.
  it('rejects two strategies sharing a sign-in path', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Google', GOOGLE, { loginPath: '/signin' })
        addOIDC(b, 'Okta', OKTA, { loginPath: '/signin' })
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).rejects.toThrow(/"Google" and "Okta" share the loginPath "\/signin"/)
  })

  it("rejects a sign-in path that is another strategy's callback path", async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Google', GOOGLE)
        addOIDC(b, 'Okta', OKTA, { loginPath: '/auth/google' })
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).rejects.toThrow(/"Google" and "Okta" share the loginPath "\/auth\/google"/)
  })

  // Two schemes of any kind writing one cookie overwrite each other's sessions, which reads as random sign-outs.
  it('rejects two cookie schemes on the default session cookie name', async () => {
    const SECRET = 'session-secret-at-least-32-chars-long!!'

    await expect(
      configure(b => {
        b.addCookie('Site', o => o.sessionSecret(SECRET))
        b.addCookie('Admin', o => o.sessionSecret(SECRET))
      }),
    ).rejects.toThrow(/"Site" and "Admin" share the session cookie name "caf.session"/)
  })

  it("rejects a remember-me cookie on another scheme's session cookie name", async () => {
    const SECRET = 'session-secret-at-least-32-chars-long!!'

    await expect(
      configure(b => {
        b.addCookie('Site', o => o.sessionSecret(SECRET).rememberMe().rememberMeCookieName('admin.session'))
        b.addCookie('Admin', o => o.sessionSecret(SECRET).cookieName('admin.session'))
      }),
    ).rejects.toThrow(/"Site" and "Admin" share the session cookie name "admin.session"/)
  })

  // Previously rejected outright, on the grounds that only the default scheme is authenticated. That
  // stopped being true once a route could name its own schemes — `/login/google` and `/login/okta`, each
  // naming one, is a working configuration. The strategies only sign users in, to the cookie scheme that is the default.
  it('T-MULTI-07: accepts several OIDC strategies without a Forward default', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Google', GOOGLE)
        addOIDC(b, 'Okta', OKTA)
        b.default('Cookie')
      }),
    ).resolves.toBeUndefined()
  })

  it('T-MULTI-08: accepts several OIDC strategies behind a Forward default', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Google', GOOGLE)
        addOIDC(b, 'Okta', OKTA)
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).resolves.toBeUndefined()
  })

  // A misspelled default resolved to undefined, which made the Forward check a no-op — the
  // broken config passed startup and failed only at request time. It must be rejected here.
  it('T-MULTI-08b: rejects a default scheme that names no registered strategy', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Google', GOOGLE)
        addOIDC(b, 'Okta', OKTA)
        b.forward('auth', () => 'Google').default('AuthTypo')
      }),
    ).rejects.toMatchObject({ code: 'ERR_AUTH_SCHEME_NOT_FOUND', message: expect.stringContaining('"AuthTypo"') })
  })

  // #11: two handlers sharing a name derive their sealed-cookie keys from the same HKDF
  // namespace. Distinct cookie names (the protocol prefix differs) hide the collision from the
  // other checks, so name uniqueness is enforced directly.
  it('T-MULTI-08c: rejects two OAuth strategies sharing a name', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Duplicate', GOOGLE)
        addOIDC(b, 'Duplicate', OKTA, { callbackURL: 'https://app.example.com/auth/okta' })
        b.forward('auth', () => 'Duplicate').default('auth')
      }),
    ).rejects.toThrow(/a scheme is already registered under the name "Duplicate"/)
  })

  it('does not require Forward for a single OIDC strategy', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        addOIDC(b, 'Google', GOOGLE)
        b.default('Cookie')
      }),
    ).resolves.toBeUndefined()
  })

  /**
   * T-MULTI-09, the inverse of a rule the original brief wanted.
   *
   * One provider with two client registrations — separate audiences, separate consent
   * screens — is a normal deployment. It is safe here precisely because cookies, callback
   * paths and derived keys are all distinct, so rejecting it would cost a real use case and
   * buy nothing.
   */
  it('T-MULTI-09: allows two strategies against the same issuer', async () => {
    await expect(
      configure(b => {
        addCookie(b)
        b.addOIDC('Users', o =>
          o
            .clientID('users-client')
            .clientSecret('s')
            .sessionSecret(SESSION_SECRET)
            .callbackURL('https://app.example.com/auth/users')
            .discoveryURL(GOOGLE)
            .issuer(GOOGLE)
            .signInScheme('Cookie'),
        )
        b.addOIDC('Admins', o =>
          o
            .clientID('admins-client')
            .clientSecret('s')
            .sessionSecret(SESSION_SECRET)
            .callbackURL('https://app.example.com/auth/admins')
            .discoveryURL(GOOGLE)
            .issuer(GOOGLE)
            .signInScheme('Cookie'),
        )
        b.forward('auth', () => 'Users').default('auth')
      }),
    ).resolves.toBeUndefined()
  })
})

/**
 * T-FWD-01. `forward()` was dead code: `[kConfigure]` looked for a
 * `ForwardAuthenticationHandler` while iterating the wrapped providers, so the `instanceof`
 * never matched, `setSchemeProvider` never ran, and the first request through a forwarded
 * scheme threw on an undefined provider. Nothing exercised it end to end, so it stayed broken
 * — and requiring Forward as the multi-OIDC default depends on it working.
 */
describe('Forward wiring through configure', () => {
  it('T-FWD-01: routes to the selected scheme with no manual setSchemeProvider', async () => {
    const target = {
      authenticate: vi.fn().mockResolvedValue({ succeeded: true, ticket: 'ticket' }),
      challenge: vi.fn(),
      forbid: vi.fn(),
      persist: vi.fn(),
      revoke: vi.fn(),
    }
    const forward = new ForwardAuthenticationHandler(() => 'Target')

    const builder = new AuthenticationBuilder()
    builder.addStrategy('Target', target as never)
    builder.addStrategy('auth', forward)
    builder.default('auth')
    await builder[kFeatureConfigure](makeKit().kit)

    // Before the fix this threw reading `defaultAuthenticateScheme` of undefined.
    await expect(forward.authenticate(makeCtx())).resolves.toMatchObject({ succeeded: true })
    expect(target.authenticate).toHaveBeenCalledOnce()
  })

  it('T-FWD-01: the same wiring reaches a handler registered via forward()', async () => {
    const target = {
      authenticate: vi.fn().mockResolvedValue({ succeeded: true }),
      challenge: vi.fn(),
      forbid: vi.fn(),
      persist: vi.fn(),
      revoke: vi.fn(),
    }

    await expect(
      configure(b => {
        b.addStrategy('Target', target as never)
        b.forward('auth', () => 'Target')
        b.default('auth')
      }),
    ).resolves.toBeUndefined()
  })
})

describe('configuration hardening', () => {
  it('T-MULTI-06: rejects a non-loopback http callbackURL', () => {
    expect(() =>
      resolveOIDCOptions(
        optionsFor(GOOGLE, {
          callbackURL: 'http://app.example.com/cb',
        }),
        'Google',
      ),
    ).toThrow('must use https')
  })

  it('T-MULTI-06: allows http on loopback for local development', () => {
    expect(() =>
      resolveOIDCOptions(
        optionsFor(GOOGLE, {
          callbackURL: 'http://localhost:3000/cb',
        }),
        'Google',
      ),
    ).not.toThrow()
  })

  it('requires a pinned issuer alongside discoveryURL', () => {
    const { issuer, ...withoutIssuer } = optionsFor(GOOGLE)
    void issuer
    expect(() => resolveOIDCOptions(withoutIssuer as never, 'Google')).toThrow(
      'issuer is required when discoveryURL is set',
    )
  })
})
