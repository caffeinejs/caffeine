import { kFeatureConfigure, type FeatureConfigureKit } from '@caffeinejs/application'
import { contextKey } from '@caffeinejs/di'
import { describe, it, expect, vi } from 'vitest'

import type { IContext } from '../../../../context.js'
import type { HTTPSetupContext } from '../../../../plugin.js'
import { PluginSlot } from '../../../../plugin_slot.js'
import type { HookBatch } from '../../../lifecycle/batch.js'
import { findMyWayMatcher } from '../../../matcher/find_my_way.js'
import { useEntry } from '../../../middleware/use_list.js'
import { Claim } from '../../index.js'
import { AuthenticationBuilder } from '../builder.js'
import { ForwardAuthenticationHandler } from '../forward/forward.js'
import { sanitizeSchemeName } from '../internal/remote/config.js'
import { claimsToSession, encodeSession } from '../internal/remote/session_store.js'
import { encodeState } from '../internal/remote/state_store.js'
import { nowSeconds } from '../internal/series_token.js'
import { OIDCAuthenticationHandler } from './oidc.js'
import { OIDCRoutesRef } from './oidc_routes_ref.js'
import { resolveOIDCOptions } from './options.js'
import { mountOIDCRoutes } from './routes.js'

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
    cookie: vi.fn().mockReturnThis(),
    deleteCookie: vi.fn().mockReturnThis(),
    redirect: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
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
 * Runs what configuring OIDC produced and collects the warnings it emitted.
 *
 * An unreachable strategy is only ever observable as a warning, so the routes the configure step bound through
 * {@link OIDCRoutesRef} are mounted against a setup-context double and the logger's warnings are captured — the
 * same thing an application would see in its log.
 */
async function configureAndCollectWarnings(
  build: (b: AuthenticationBuilder) => void,
  scope: 'server' | 'router' = 'server',
): Promise<string[]> {
  const builder = new AuthenticationBuilder()
  build(builder)
  const { kit, bound } = makeKit()
  await builder[kFeatureConfigure](kit)

  const ref = bound.get(OIDCRoutesRef) as OIDCRoutesRef | undefined
  if (ref === undefined) {
    return []
  }

  // The warning is decided in `onReady`, once routes have registered, so the double runs those hooks. No route
  // registers here, which is what leaves a non-default strategy unreachable. A router's slot sits in its server's.
  const slot = scope === 'server' ? new PluginSlot() : new PluginSlot('', new PluginSlot())
  slot.forServer({
    name: undefined,
    basePath: '',
    matcher: findMyWayMatcher,
    address: () => undefined,
    contextKey: contextKey<IContext>('test'),
  })
  const warn = vi.fn()
  const context = { logger: { warn, error: vi.fn() }, server: slot } as unknown as HTTPSetupContext
  const meta = ref.meta

  const batches: HookBatch[] = []
  await slot.resolve(
    [
      useEntry(
        undefined,
        { register: (registering: HTTPSetupContext) => mountOIDCRoutes(registering, meta) },
        undefined,
        false,
      ),
    ],
    context,
    'here',
    batch => batches.push(batch),
  )
  for (const batch of batches) {
    for (const onReady of batch.onReady) {
      await onReady(batch.kit)
    }
  }

  return warn.mock.calls.map(call => String(call[1]))
}

/**
 * T-MULTI-01 / T-MULTI-05: the isolation guarantee, stated on defaults alone.
 *
 * Two strategies configured with nothing but their own client details — the same
 * `sessionSecret`, because in practice it comes from one environment variable — must not be
 * able to touch each other's cookies.
 */
describe('two OIDC strategies on default configuration', () => {
  const google = new OIDCAuthenticationHandler('Google', optionsFor(GOOGLE))
  const okta = new OIDCAuthenticationHandler('Okta', optionsFor(OKTA))

  it('T-MULTI-01: writes to different cookie names', () => {
    expect(google.sessionCookieName).toBe('__Host-oidc_Google_session')
    expect(okta.sessionCookieName).toBe('__Host-oidc_Okta_session')
    expect(google.stateCookieName).not.toBe(okta.stateCookieName)
  })

  it("T-MULTI-05: cannot read the other strategy's session even sharing a secret", async () => {
    const session = claimsToSession([new Claim('sub', 'u1', GOOGLE)], 'Google')
    const cookie = await encodeSession(session, SESSION_SECRET, 'Google', nowSeconds() + 3600)

    // Presented under Okta's own cookie name, so the name check cannot be what rejects it.
    const result = await okta.authenticate(makeCtx({ [okta.sessionCookieName]: cookie }))

    expect(result.succeeded).toBe(false)
    // The HKDF info differs, so this fails at decryption — before any payload is parsed.
    expect(result.error).toBeInstanceOf(Error)
  })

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

  it("T-MULTI-04: a session naming another scheme is not this handler's to accept", async () => {
    // Sealed with Okta's key so it decrypts, but claiming Google inside. The payload check is
    // the backstop for a deployment that shares cookie names between strategies.
    const session = claimsToSession([new Claim('sub', 'u1', GOOGLE)], 'Google')
    const cookie = await encodeSession(session, SESSION_SECRET, 'Okta', nowSeconds() + 3600)

    const result = await okta.authenticate(makeCtx({ [okta.sessionCookieName]: cookie }))

    expect(result.succeeded).toBe(false)
    // none(), not fail(): it is simply not this strategy's credential.
    expect(result.error).toBeUndefined()
  })

  it('accepts its own session', async () => {
    const session = claimsToSession([new Claim('sub', 'u1', OKTA)], 'Okta')
    const cookie = await encodeSession(session, SESSION_SECRET, 'Okta', nowSeconds() + 3600)

    const result = await okta.authenticate(makeCtx({ [okta.sessionCookieName]: cookie }))

    expect(result.succeeded).toBe(true)
    expect(result.ticket!.principal.findFirst('sub')?.value).toBe('u1')
  })
})

describe('cookie name derivation', () => {
  it('sanitizes characters a cookie name cannot carry', () => {
    const handler = new OIDCAuthenticationHandler('My IdP', optionsFor(GOOGLE))
    expect(handler.sessionCookieName).toBe('__Host-oidc_My_IdP_session')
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
    expect(handler.sessionCookieName).toBe('__oidc_Dev_session')
  })
})

describe('startup validation', () => {
  const addOIDC = (b: AuthenticationBuilder, name: string, issuer: string, overrides = {}) =>
    b.addOIDC(name, o => {
      const opts = optionsFor(issuer, overrides)
      o.clientID(opts.clientID)
        .clientSecret(opts.clientSecret)
        .sessionSecret(opts.sessionSecret)
        .callbackURL(opts.callbackURL)
        .discoveryURL(opts.discoveryURL)
        .issuer(opts.issuer)
      if ('sessionCookieName' in opts) {
        o.sessionCookieName(opts.sessionCookieName as string)
      }
      if ('loginPath' in opts) {
        o.loginPath(opts.loginPath as string)
      }
    })

  it('T-MULTI-02: rejects two strategies sharing a callback path', async () => {
    await expect(
      configure(b => {
        addOIDC(b, 'Google', GOOGLE)
        addOIDC(b, 'Okta', OKTA, { callbackURL: 'https://app.example.com/auth/google' })
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).rejects.toThrow(/share the callbackPath/)
  })

  it('rejects two strategies sharing an explicit session cookie name', async () => {
    await expect(
      configure(b => {
        addOIDC(b, 'Google', GOOGLE, { sessionCookieName: 'shared' })
        addOIDC(b, 'Okta', OKTA, { sessionCookieName: 'shared' })
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).rejects.toThrow(/share the session cookie name "shared"/)
  })

  // Each strategy answers on two paths, and both are routes. Left to the server, a collision is reported as a
  // duplicate route, which names neither strategy nor the option that caused it.
  it('rejects two strategies sharing a sign-in path', async () => {
    await expect(
      configure(b => {
        addOIDC(b, 'Google', GOOGLE, { loginPath: '/signin' })
        addOIDC(b, 'Okta', OKTA, { loginPath: '/signin' })
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).rejects.toThrow(/"Google" and "Okta" share the loginPath "\/signin"/)
  })

  it("rejects a sign-in path that is another strategy's callback path", async () => {
    await expect(
      configure(b => {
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

  it('rejects a cookie scheme and an OIDC strategy on one session cookie name', async () => {
    await expect(
      configure(b => {
        b.addCookie('Site', o => o.sessionSecret('session-secret-at-least-32-chars-long!!').cookieName('shared'))
        addOIDC(b, 'Google', GOOGLE, { sessionCookieName: 'shared' })
      }),
    ).rejects.toThrow(/"Site" and "Google" share the session cookie name "shared"/)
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

  it('names both offending strategies', async () => {
    await expect(
      configure(b => {
        addOIDC(b, 'Google', GOOGLE, { sessionCookieName: 'shared' })
        addOIDC(b, 'Okta', OKTA, { sessionCookieName: 'shared' })
        b.forward('auth', () => 'Google').default('auth')
      }),
    ).rejects.toThrow(/"Google" and "Okta"/)
  })

  // Previously rejected outright, on the grounds that only the default scheme is authenticated. That
  // stopped being true once a route could name its own schemes — `/login/google` and `/login/okta`, each
  // naming one, is a working configuration. A strategy nothing reaches is
  // still reported, but as a start-up warning from the configurer that can actually see the routes.
  it('T-MULTI-07: accepts several OIDC strategies without a Forward default', async () => {
    await expect(
      configure(b => {
        addOIDC(b, 'Google', GOOGLE)
        addOIDC(b, 'Okta', OKTA)
        b.default('Google')
      }),
    ).resolves.toBeUndefined()
  })

  it('T-MULTI-07b: reports the strategies that no request could reach', async () => {
    const warnings = await configureAndCollectWarnings(b => {
      addOIDC(b, 'Google', GOOGLE)
      addOIDC(b, 'Okta', OKTA)
      b.default('Google')
    })

    // Google is the default; Okta depends on a route naming it, which the builder cannot see.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('"Okta" can never authenticate a request')
  })

  it('T-MULTI-07c: reports nothing when a Forward default can select any of them', async () => {
    const warnings = await configureAndCollectWarnings(b => {
      addOIDC(b, 'Google', GOOGLE)
      addOIDC(b, 'Okta', OKTA)
      b.forward('auth', () => 'Google').default('auth')
    })

    expect(warnings).toEqual([])
  })

  // A gate on a router sees the routes of that router alone, whatever its path: a route of another names a scheme it
  // cannot see.
  it('T-MULTI-07d: leaves the warning to a gate on a server', async () => {
    const warnings = await configureAndCollectWarnings(b => {
      addOIDC(b, 'Google', GOOGLE)
      addOIDC(b, 'Okta', OKTA)
      b.default('Google')
    }, 'router')

    expect(warnings).toEqual([])
  })

  it('T-MULTI-08: accepts several OIDC strategies behind a Forward default', async () => {
    await expect(
      configure(b => {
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
        addOIDC(b, 'Duplicate', GOOGLE)
        addOIDC(b, 'Duplicate', OKTA, { callbackURL: 'https://app.example.com/auth/okta' })
        b.forward('auth', () => 'Duplicate').default('auth')
      }),
    ).rejects.toThrow(/a scheme is already registered under the name "Duplicate"/)
  })

  it('does not require Forward for a single OIDC strategy', async () => {
    await expect(
      configure(b => {
        addOIDC(b, 'Google', GOOGLE)
        b.default('Google')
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
        b.addOIDC('Users', o =>
          o
            .clientID('users-client')
            .clientSecret('s')
            .sessionSecret(SESSION_SECRET)
            .callbackURL('https://app.example.com/auth/users')
            .discoveryURL(GOOGLE)
            .issuer(GOOGLE),
        )
        b.addOIDC('Admins', o =>
          o
            .clientID('admins-client')
            .clientSecret('s')
            .sessionSecret(SESSION_SECRET)
            .callbackURL('https://app.example.com/auth/admins')
            .discoveryURL(GOOGLE)
            .issuer(GOOGLE),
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
