import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../../application.js'
import {
  AuthenticateResult,
  Authentication,
  AuthenticationTicket,
  Authorization,
  BaseAuthenticationHandler,
  Claim,
  type IContext,
  Identity,
  Principal,
  type WebApplication,
  Router,
} from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { healthProbes } from '../../health/index.js'
import { authentication } from '../../security/security.js'

/**
 * Scenario: a listener with authentication and authorization.
 *
 * What a route on a listener requires is what its router declares, exactly as on the application's own server,
 * and only a gate registered on that server authenticates it: the application's own server neither protects its
 * routes nor exposes them. Every request goes over a real socket, to the port the server it targets listens on.
 */

const listener = { host: '127.0.0.1', port: 0 }

/** Authenticates `user[:role,role]` from `header`, as a principal holding those roles. */
class HeaderScheme extends BaseAuthenticationHandler<object> {
  constructor(
    private readonly scheme: string,
    private readonly header: string,
  ) {
    super({})
  }

  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    const value = ctx.req.header(this.header)
    if (value === undefined) {
      return AuthenticateResult.none()
    }

    const [user, roles = ''] = value.split(':')
    const claims = [
      new Claim('sub', user, ''),
      ...roles
        .split(',')
        .filter(Boolean)
        .map(role => new Claim('roles', role, '')),
    ]

    return AuthenticateResult.success(
      new AuthenticationTicket(new Principal(true, [new Identity(this.scheme, true, claims)]), this.scheme),
    )
  }

  override async challenge(ctx: IContext): Promise<void> {
    ctx.status(401).header('x-challenged-by', this.scheme)
  }
}

/** Two schemes: `App`, the application default, from `x-app`, and `Ops` from `x-ops`. */
const schemes = () =>
  Authentication(a =>
    a
      .addStrategy('App', new HeaderScheme('App', 'x-app'))
      .addStrategy('Ops', new HeaderScheme('Ops', 'x-ops'))
      .default('App'),
  )

const metrics = () => new Router('/metrics').get('/', () => ({ metrics: true }))

/** `/metrics`, mounted on `admin`, for an `Ops` operator alone. */
const protectedMetrics = () =>
  new Router('/metrics').authorize({ schemes: ['Ops'], roles: ['operator'] }).get('/', () => ({ metrics: true }))

const api = () => new Router('/api').get('/', () => ({ api: true }))

describe('a listener with authentication and authorization', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  async function status(origin: string, path: string, headers?: Record<string, string>): Promise<number> {
    return (await fetch(`${origin}${path}`, { headers })).status
  }

  function listenerOrigin(name = 'admin'): string {
    return app!.listeners.get(name)!.address!.origin
  }

  it("answers 401, 403 and 200 under its router's scheme and roles, while the application server stays open", async () => {
    app = createWebApplication({ adapter: adapter() })
      .install(schemes())
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .use(authentication())
          .mount(protectedMetrics()),
      )
      .server(() => ({ listen: listener }))
      .mount(api()) as WebApplication

    await app.run()

    expect(await status(listenerOrigin(), '/metrics')).toBe(401)
    expect(await status(listenerOrigin(), '/metrics', { 'x-ops': 'bob:viewer' })).toBe(403)
    expect(await status(listenerOrigin(), '/metrics', { 'x-ops': 'alice:operator' })).toBe(200)
    // The router names its scheme, so the application default authenticates nobody there.
    expect(await status(listenerOrigin(), '/metrics', { 'x-app': 'alice:operator' })).toBe(401)

    // Neither server serves the other's routes, and the application's own needs nothing.
    expect(await status(app.address!.origin, '/api')).toBe(200)
    expect(await status(app.address!.origin, '/metrics')).toBe(404)
    expect(await status(listenerOrigin(), '/api', { 'x-ops': 'alice:operator' })).toBe(404)
  })

  it("reaches a listener's undeclared routes with the application's fallback policy", async () => {
    app = createWebApplication({ adapter: adapter() })
      .install(schemes())
      .install(Authorization(z => z.requireAuthenticatedByDefault()))
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .use(authentication())
          .mount(metrics()),
      )
      .use(authentication())
      .server(() => ({ listen: listener }))
      .mount(api()) as WebApplication

    await app.run()

    expect(await status(listenerOrigin(), '/metrics')).toBe(401)
    expect(await status(listenerOrigin(), '/metrics', { 'x-app': 'alice' })).toBe(200)
    expect(await status(app.address!.origin, '/api')).toBe(401)
  })

  // A gate covers the routes of the server it was registered on, and only those.
  describe('without a gate on the server', () => {
    it('refuses a protected route at start-up, naming the route and the fix', async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(schemes())
        .listener('admin', l => l.server(() => ({ listen: listener })).mount(protectedMetrics()))
        .mount(api()) as WebApplication

      const error = await app.bootstrap().catch((error: unknown) => error)

      expect(error).toMatchObject({ code: 'ERR_AUTHENTICATION_GATE_REQUIRED' })
      expect((error as Error).message).toContain('/metrics')
      expect((error as Error).message).toContain('.listener(name, l => l.use(authentication()))')
    })

    it("refuses it with the application's own server gated", async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(schemes())
        .listener('admin', l => l.server(() => ({ listen: listener })).mount(protectedMetrics()))
        .use(authentication())
        .mount(api()) as WebApplication

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_AUTHENTICATION_GATE_REQUIRED' })
    })

    it('refuses an undeclared route the fallback policy reaches', async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(schemes())
        .install(Authorization(z => z.requireAuthenticatedByDefault()))
        .listener('admin', l => l.server(() => ({ listen: listener })).mount(metrics()))
        .use(authentication())
        .mount(api()) as WebApplication

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_AUTHENTICATION_GATE_REQUIRED' })
    })
  })

  describe('OIDC', () => {
    const oidc = () =>
      Authentication(auth =>
        auth
          .addCookie(c => c.sessionSecret('ops-oidc-test-session-secret-32ch!').secure(false))
          .addOIDC('Google', opts =>
            opts
              .clientID('ops-client')
              .clientSecret('ops-client-secret')
              .sessionSecret('ops-oidc-test-session-secret-32ch!')
              .callbackURL('https://app.example.com/oidc/callback')
              .authorizationEndpoint('https://idp.example.com/auth')
              .tokenEndpoint('https://idp.example.com/token')
              .jwksURI('https://idp.example.com/jwks')
              .issuer('https://idp.example.com'),
          )
          .default('Cookie')
          .defaultChallenge('Google'),
      )

    // The routes register once, on the first gate to install, and the application's own server is built first.
    it("serves the login callback from the application's own gate, and not from the listener's", async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(oidc())
        .listener('admin', l =>
          l
            .server(() => ({ listen: listener }))
            .use(authentication())
            .mount(metrics()),
        )
        .use(authentication())
        .server(() => ({ listen: listener })) as WebApplication

      await app.run()

      expect(await status(app.address!.origin, '/oidc/callback')).not.toBe(404)
      expect(await status(listenerOrigin(), '/oidc/callback')).toBe(404)
    })

    it("serves the login callback from a listener's gate when it is the only one", async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(oidc())
        .listener('admin', l =>
          l
            .server(() => ({ listen: listener }))
            .use(authentication())
            .mount(metrics()),
        )
        .server(() => ({ listen: listener })) as WebApplication

      await app.run()

      expect(await status(listenerOrigin(), '/oidc/callback')).not.toBe(404)
      expect(await status(app.address!.origin, '/oidc/callback')).toBe(404)
    })

    it('keeps the login callback off a listener whose gate turns the OIDC routes off', async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(oidc())
        .listener('admin', l =>
          l
            .server(() => ({ listen: listener }))
            .use(authentication(g => g.oidcRoutes(false)))
            .mount(metrics()),
        ) as WebApplication

      await app.run()

      expect(await status(listenerOrigin(), '/oidc/callback')).toBe(404)
    })
  })

  describe('refusals at start-up', () => {
    it('refuses a protected route with authentication never installed', async () => {
      app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
        l.server(() => ({ listen: listener })).mount(protectedMetrics()),
      ) as WebApplication

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_AUTHENTICATION_REQUIRED' })
    })

    it('refuses a gate on a server with authentication never installed', async () => {
      app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .use(authentication())
          .mount(metrics()),
      ) as WebApplication

      await expect(app.bootstrap()).rejects.toMatchObject({
        code: 'ERR_FEATURE_NOT_INSTALLED',
        message: expect.stringMatching(/Cannot use feature "auth"/),
      })
    })

    it('refuses a route naming a scheme nothing registered', async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(schemes())
        .listener('admin', l =>
          l
            .server(() => ({ listen: listener }))
            .use(authentication())
            .mount(new Router('/metrics').authorize({ schemes: ['Missing'] }).get('/', () => ({ metrics: true }))),
        ) as WebApplication

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_AUTH_SCHEME_NOT_FOUND' })
    })
  })
})
