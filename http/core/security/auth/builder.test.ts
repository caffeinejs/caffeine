import { kFeatureConfigure, type FeatureConfigureKit } from '@caffeinejs/application'
import { CaffeineIoC, token } from '@caffeinejs/di'
import { afterEach, describe, it, expect, vi } from 'vitest'

import { createWebApplication } from '../../../application.js'
import type { IContext } from '../../../context.js'
import { node } from '../../../platform/node.testkit.js'
import { authentication } from '../security.js'
import { Authentication } from './auth.js'
import { AuthenticationBuilder } from './builder.js'
import type { AuthSchemeDescriptor } from './descriptor.js'
import { ErrAuthConfiguration, ErrAuthSchemeNotFound } from './errors.js'
import { BaseAuthenticationHandler, type AuthenticationHandler, type SignInAuthenticationHandler } from './handler.js'
import { kAuthSchemeDescriptors } from './keys.js'
import type { OAuth2AuthenticationOptionsBuilder } from './oauth/options.js'
import { AuthenticationSchemeProvider } from './scheme_provider.js'
import { AuthenticateResult, type AuthenticationTicket } from './ticket.js'

// Long enough for HS256: a JWT scheme refuses a secret shorter than the hash it feeds.
const SECRET = 'builder-test-secret-of-at-least-32-bytes'

function makeKit(): FeatureConfigureKit {
  const internal = vi.fn()
  const toValue = vi.fn().mockReturnValue({ internal })
  const bind = vi.fn().mockReturnValue({ toValue })
  const wrap = vi.fn().mockReturnValue({ get: vi.fn() })
  return {
    container: { bind, wrap },
    config: {},
    store: {},
  } as unknown as FeatureConfigureKit
}

describe('AuthenticationBuilder[kFeatureConfigure]()', () => {
  it('throws when no strategies are registered and no default scheme is set', () => {
    const builder = new AuthenticationBuilder()
    expect(() => builder[kFeatureConfigure](null as unknown as FeatureConfigureKit)).toThrow(
      'Cannot configure authentication: no strategies are registered',
    )
  })

  it('throws when multiple strategies are registered and no default scheme is set', () => {
    const validate = vi.fn()
    const builder = new AuthenticationBuilder()
    builder.addBasic(o => o.validate(validate)).addJWTBearer(o => o.secret(SECRET).allowAnyIssuer().allowAnyAudience())

    expect(() => builder[kFeatureConfigure](null as unknown as FeatureConfigureKit)).toThrow(
      'Cannot configure authentication: multiple strategies are registered and no default scheme is set',
    )
  })

  it('does not throw when exactly one strategy is registered and no default is set', () => {
    const builder = new AuthenticationBuilder()
    builder.addBasic(o => o.validate(vi.fn()))

    expect(builder[kFeatureConfigure](makeKit())).toBeUndefined()
  })

  it('does not throw when an explicit default is set with one strategy', () => {
    const builder = new AuthenticationBuilder()
    builder.addBasic(o => o.validate(vi.fn())).default('Basic')

    expect(builder[kFeatureConfigure](makeKit())).toBeUndefined()
  })

  it('does not throw when an explicit default is set with multiple strategies', () => {
    const builder = new AuthenticationBuilder()
    builder
      .addBasic(o => o.validate(vi.fn()))
      .addJWTBearer(o => o.secret(SECRET).allowAnyIssuer().allowAnyAudience())
      .default('Basic')

    expect(builder[kFeatureConfigure](makeKit())).toBeUndefined()
  })

  // A default is used for every request that names no scheme of its own, so a name that resolves to nothing
  // fails all of them. It used to be checked only when an OAuth strategy was registered, and the challenge and
  // forbid defaults never.
  it.each([
    ['default', (b: AuthenticationBuilder) => b.default('Basci')],
    ['challenge', (b: AuthenticationBuilder) => b.defaultChallenge('Basci')],
    ['forbid', (b: AuthenticationBuilder) => b.defaultForbid('Basci')],
  ])('throws when the %s scheme names no registered scheme', (_label, misspell) => {
    const builder = new AuthenticationBuilder().addBasic(o => o.validate(vi.fn()))
    misspell(builder)

    expect(() => builder[kFeatureConfigure](makeKit())).toThrow(
      expect.objectContaining({ code: 'ERR_AUTH_SCHEME_NOT_FOUND', message: expect.stringContaining('"Basci"') }),
    )
  })

  // The second registration used to replace the first without a word.
  it.each([
    ['two built-in schemes', (b: AuthenticationBuilder) => b.addBasic('api', o => o.validate(vi.fn()))],
    ['a built-in scheme and a strategy', (b: AuthenticationBuilder) => b.addStrategy('api', handler())],
    ['a built-in scheme and a forward', (b: AuthenticationBuilder) => b.forward('api', () => 'api')],
  ])('throws when a name is registered twice: %s', (_label, again) => {
    const builder = new AuthenticationBuilder().addJWTBearer('api', o =>
      o.secret(SECRET).allowAnyIssuer().allowAnyAudience(),
    )

    expect(() => again(builder)).toThrow(/a scheme is already registered under the name "api"/)
  })

  // A named token used to be stored as if it were the handler, and every request failed on
  // "handler.authenticate is not a function". The container is asked only when the handler is: nothing is
  // registered while features configure.
  it.each([
    ['a symbol token', token<AuthenticationHandler>(Symbol('handler'))],
    ['a string token', token<AuthenticationHandler>('handler')],
    ['a class', StubHandler],
  ])('resolves a strategy registered by %s from the container', (_label, key) => {
    const bound = new Map<unknown, unknown>()
    const kit = makeKit()
    vi.mocked(kit.container.bind).mockImplementation(((k: unknown, configure: (spec: unknown) => void) => {
      configure({ toValue: (value: unknown) => (bound.set(k, value), { internal: vi.fn() }) })
    }) as never)
    const builder = new AuthenticationBuilder().addStrategy('api', key as never)

    expect(builder[kFeatureConfigure](kit)).toBeUndefined()
    expect(kit.container.wrap).not.toHaveBeenCalled()

    const schemes = bound.get(AuthenticationSchemeProvider) as AuthenticationSchemeProvider
    schemes.schemeFor('api')!.get()

    expect(kit.container.wrap).toHaveBeenCalledWith(key)
  })

  it('uses a strategy registered as an instance as it is', () => {
    const kit = makeKit()
    const builder = new AuthenticationBuilder().addStrategy('api', handler())

    expect(builder[kFeatureConfigure](kit)).toBeUndefined()
    expect(kit.container.wrap).not.toHaveBeenCalled()
  })
})

class StubHandler extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  authenticate(): Promise<AuthenticateResult> {
    return Promise.resolve(AuthenticateResult.none())
  }
}

function handler(): AuthenticationHandler {
  return new StubHandler()
}

const PROVIDER = 'https://provider.test'

/** A strategy whose callback lands on `/auth/callback`. */
function oauth(o: OAuth2AuthenticationOptionsBuilder): OAuth2AuthenticationOptionsBuilder {
  return o
    .clientID('client')
    .clientSecret('client-secret')
    .sessionSecret(SECRET)
    .authorizationEndpoint(`${PROVIDER}/authorize`)
    .tokenEndpoint(`${PROVIDER}/token`)
    .userInfoEndpoint(`${PROVIDER}/me`)
    .subjectClaim('id')
    .callbackURL('https://app.test/auth/callback')
}

/** What configuring `builder` refuses with, or `undefined` when it configures. */
function refusal(builder: AuthenticationBuilder): unknown {
  try {
    void builder[kFeatureConfigure](makeKit())
  } catch (e) {
    return e
  }
  return undefined
}

/** A scheme that keeps a session of its own, which a callback can sign in to. */
class OwnSignIn extends StubHandler implements SignInAuthenticationHandler {
  readonly signsIn = true as const
  readonly persisted: AuthenticationTicket[] = []

  override persist(_ctx: IContext, ticket: AuthenticationTicket): Promise<void> {
    this.persisted.push(ticket)
    return Promise.resolve()
  }
}

describe('AuthenticationBuilder: the scheme an OAuth strategy signs in to', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('refuses an OAuth strategy whose sign-in scheme is not registered', () => {
    const builder = new AuthenticationBuilder()
      .addCookie(c => c.sessionSecret(SECRET).secure(false))
      .addOAuth2('Google', o => oauth(o).signInScheme('Nope'))
      .default('Cookie')

    expect(refusal(builder)).toBeInstanceOf(ErrAuthSchemeNotFound)
  })

  it('refuses an OAuth strategy that is the only scheme, since it has nothing to sign in to', () => {
    const err = refusal(new AuthenticationBuilder().addOAuth2('Google', oauth))

    expect(err).toBeInstanceOf(ErrAuthConfiguration)
    expect(err).toMatchObject({ code: 'ERR_AUTH_CONFIGURATION' })
  })

  it('refuses a Forward default as a sign-in scheme', () => {
    const err = refusal(
      new AuthenticationBuilder()
        .addOAuth2('Google', oauth)
        .forward('Pick', () => 'Google')
        .default('Pick'),
    )

    expect(err).toBeInstanceOf(ErrAuthConfiguration)
    expect(err).toMatchObject({ code: 'ERR_AUTH_CONFIGURATION' })
  })

  it('refuses a JWT default as a sign-in scheme', () => {
    const err = refusal(
      new AuthenticationBuilder()
        .addOAuth2('Google', oauth)
        .addJWTBearer('api', o => o.secret(SECRET).allowAnyIssuer().allowAnyAudience())
        .default('api'),
    )

    expect(err).toBeInstanceOf(ErrAuthConfiguration)
    expect(err).toMatchObject({ code: 'ERR_AUTH_CONFIGURATION' })
  })

  it('refuses saving tokens into a cookie scheme without a session store', () => {
    const err = refusal(
      new AuthenticationBuilder()
        .addCookie(c => c.sessionSecret(SECRET).secure(false))
        .addOAuth2('Google', o => oauth(o).saveTokens())
        .default('Cookie'),
    )

    // The same scheme without `saveTokens` configures, so the refusal is about the tokens.
    expect(
      refusal(
        new AuthenticationBuilder()
          .addCookie(c => c.sessionSecret(SECRET).secure(false))
          .addOAuth2('Google', oauth)
          .default('Cookie'),
      ),
    ).toBeUndefined()

    expect(err).toBeInstanceOf(ErrAuthConfiguration)
    expect(err).toMatchObject({ code: 'ERR_AUTH_CONFIGURATION' })
  })

  // The ticket a callback signs in carries this strategy as its issuer: an application's own scheme can tell whose
  // sign-in it is keeping.
  it("accepts an application's own sign-in handler", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: () => Promise.resolve(url === `${PROVIDER}/token` ? { access_token: 'at' } : { id: 'u1' }),
      })),
    )
    const own = new OwnSignIn()
    const app = createWebApplication({ adapter: node() })
      .install(Authentication(a => a.addStrategy('Own', own).addOAuth2('Google', oauth).default('Own')))
      .use(authentication())
    await app.bootstrap()

    const started = await app.request('/auth/callback/login', { redirect: 'manual' })
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!
    const cookie = started.headers
      .getSetCookie()
      .map(line => line.split(';')[0])
      .join('; ')
    const back = await app.request(`/auth/callback?code=c&state=${state}`, { headers: { cookie }, redirect: 'manual' })

    expect(back.status).toBe(302)
    expect(own.persisted).toHaveLength(1)
    expect(own.persisted[0].scheme).toBe('Google')
    expect(own.persisted[0].properties?.issuingScheme).toBe('Google')
    expect(own.persisted[0].principal.findFirst('sub')?.value).toBe('u1')

    await app.close()
  })

  // A scheme registered by container key cannot be looked at while features configure, so its contract is checked
  // when a sign-in first reaches it, and fails closed.
  it('refuses, on first use, a container-key sign-in scheme without the contract', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: () => Promise.resolve(url === `${PROVIDER}/token` ? { access_token: 'at' } : { id: 'u1' }),
      })),
    )
    const keyed = token<AuthenticationHandler>('keyed-scheme')
    const container = new CaffeineIoC()
    const handler = new StubHandler()
    container.bind(keyed, t => t.toValue(handler))
    const failures: Error[] = []
    const app = createWebApplication({ adapter: node(), container })
      .install(
        Authentication(a =>
          a
            .addStrategy('Keyed', keyed)
            .addOAuth2('Google', o =>
              oauth(o)
                .signInScheme('Keyed')
                .onFail((_ctx, error) => void failures.push(error)),
            )
            .default('Keyed'),
        ),
      )
      .use(authentication())
    await app.bootstrap()

    const started = await app.request('/auth/callback/login', { redirect: 'manual' })
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!
    const cookie = started.headers
      .getSetCookie()
      .map(line => line.split(';')[0])
      .join('; ')
    const back = await app.request(`/auth/callback?code=c&state=${state}`, { headers: { cookie }, redirect: 'manual' })

    expect(back.status).toBe(400)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toBeInstanceOf(ErrAuthConfiguration)

    await app.close()
  })

  it('describes an OAuth strategy by the cookie it signs in to', () => {
    const bound = new Map<unknown, unknown>()
    const kit = makeKit()
    vi.mocked(kit.container.bind).mockImplementation(((k: unknown, configure: (spec: unknown) => void) => {
      configure({ toValue: (value: unknown) => (bound.set(k, value), { internal: vi.fn() }) })
    }) as never)

    const builder = new AuthenticationBuilder()
      .addCookie(c => c.sessionSecret(SECRET).secure(false).cookieName('app_session'))
      .addOAuth2('Google', oauth)
      .default('Cookie')
    expect(builder[kFeatureConfigure](kit)).toBeUndefined()

    const descriptors = bound.get(kAuthSchemeDescriptors) as Map<string, AuthSchemeDescriptor>
    const described = descriptors.get('Google')!

    expect(described).toMatchObject({ kind: 'apiKey', in: 'cookie', name: 'app_session' })
    expect(described.flows).toBeDefined()
  })
})
