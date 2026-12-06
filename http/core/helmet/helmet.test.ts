import { $t } from '@caffeinejs/application/schema'
import { Day, Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Catch } from '../../decorators/catch.js'
import type { HTTPPlugin } from '../../plugin.js'
import { ErrConfiguration } from '../error/common.js'
import type { ErrorHandler } from '../error/handler.js'
import { ErrHTTPNotFound } from '../error/http.js'
import { Router, type AnyRouter } from '../routing/programmatic/programmatic.js'
import { Authentication } from '../security/auth/auth.js'
import { BaseAuthenticationHandler } from '../security/auth/handler.js'
import { AuthenticateResult } from '../security/auth/ticket.js'
import { authentication } from '../security/security.js'
import { cspNonce, helmet, type HelmetBuilder } from './helmet.js'

const DEFAULT_CSP =
  "default-src 'self'; base-uri 'self'; font-src 'self' https: data:; form-action 'self'; frame-ancestors 'self'; " +
  "img-src 'self' data:; object-src 'none'; script-src 'self'; script-src-attr 'none'; " +
  "style-src 'self' https: 'unsafe-inline'; upgrade-insecure-requests"

// helmet's headers on a cleartext answer, as the plugin writes them by default.
const DEFAULTS: Readonly<Record<string, string>> = {
  'content-security-policy': DEFAULT_CSP,
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'origin-agent-cluster': '?1',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-dns-prefetch-control': 'off',
  'x-download-options': 'noopen',
  'x-frame-options': 'SAMEORIGIN',
  'x-permitted-cross-domain-policies': 'none',
  'x-xss-protection': '0',
}

let app: { close(): Promise<void> } | undefined

afterEach(async () => {
  await app?.close().catch(() => undefined)
  app = undefined
})

const root = () => new Router('/').get('/').handler(() => 'ok')

async function serve(configure?: (h: HelmetBuilder) => void, ...routers: AnyRouter[]) {
  const built = createWebApplication()
    .use(helmet(configure))
    .mount(...(routers.length === 0 ? [root()] : routers))
  app = built
  await built.bootstrap()
  return built
}

async function refusalAtStart(build: () => { bootstrap(): Promise<unknown>; close(): Promise<void> }) {
  const built = build()
  app = built
  const err = await built.bootstrap().then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(err).toBeInstanceOf(ErrConfiguration)
  return err as ErrConfiguration
}

// A request to a full URL: its scheme is what the server reads as the connection's.
const get = async (
  built: { fetch(request: Request): Promise<Response> | Response },
  url: string,
  headers?: Record<string, string>,
) => built.fetch(new Request(url, { headers }))

/** Authenticates no request: challenges every one. */
class HeaderScheme extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(): Promise<AuthenticateResult> {
    return AuthenticateResult.none()
  }

  override async challenge(ctx: IContext): Promise<void> {
    ctx.status(401).header('www-authenticate', 'Header')
  }
}

// A plugin registered after `helmet()` whose hook, added to every route, runs after the handler's, as a response
// cache's does: it may turn the answer into a 304, or restore headers a stored answer carried.
function laterHook(onSend: (ctx: IContext) => void): HTTPPlugin {
  return { register: context => void context.server.onRoute(route => void route.onSend(onSend)) }
}

// A plugin registered before `helmet()` that answers a request no route matched before helmet()'s hooks run.
const earlyAnswer: HTTPPlugin = {
  register: context =>
    void context.server.onRequest(ctx => {
      if (ctx.route === undefined) {
        ctx.status(418).body('teapot')
      }
    }),
}

describe('helmet()', () => {
  describe('by default', () => {
    it("writes helmet's headers on an answer, and no HSTS over cleartext", async () => {
      const res = await get(await serve(), 'http://localhost/')

      expect(res.status).toBe(200)
      for (const [name, value] of Object.entries(DEFAULTS)) {
        expect([name, res.headers.get(name)]).toEqual([name, value])
      }
      expect(res.headers.get('strict-transport-security')).toBe(null)
      expect(res.headers.get('cross-origin-embedder-policy')).toBe(null)
      expect(res.headers.get('permissions-policy')).toBe(null)
      expect(res.headers.get('reporting-endpoints')).toBe(null)
    })

    it.each<[string, (built: Awaited<ReturnType<typeof serve>>) => Promise<Response>, number]>([
      ['a 404 no route matched', built => built.request('/missing'), 404],
      ['a failed handler', built => built.request('/boom'), 500],
      ['a HEAD request', built => built.request('/', { method: 'HEAD' }), 200],
      ['a 304', built => built.request('/not-modified'), 304],
    ])('reaches %s', async (_, send, status) => {
      const built = await serve(
        undefined,
        root(),
        new Router('/boom').get('/').handler(() => {
          throw new Error('x')
        }),
        new Router('/not-modified').get('/').handler(ctx => void ctx.status(304).body()),
      )

      const res = await send(built)

      expect(res.status).toBe(status)
      expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(res.headers.get('content-security-policy')).toBe(DEFAULT_CSP)
    })

    it("reaches the gate's refusal, registered before it", async () => {
      const built = createWebApplication()
        .install(Authentication(a => a.addStrategy('Header', new HeaderScheme()).default('Header')))
        .use(helmet())
        .use(authentication())
        .mount(
          new Router('/p')
            .authorize({ roles: [] })
            .get('/')
            .handler(() => 'ok'),
        )
      app = built
      await built.bootstrap()

      const res = await built.request('/p')

      expect(res.status).toBe(401)
      expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(res.headers.get('content-security-policy')).toBe(DEFAULT_CSP)
    })

    it('reaches a request no route matched that an earlier hook answered', async () => {
      const built = createWebApplication().use(earlyAnswer).use(helmet()).mount(root())
      app = built
      await built.bootstrap()

      const res = await built.request('/missing')

      expect(res.status).toBe(418)
      expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(res.headers.get('content-security-policy')).toBe(DEFAULT_CSP)
    })

    it('leaves a header the answer already carries as it is', async () => {
      const built = await serve(
        undefined,
        new Router('/own').get('/').handler(ctx => {
          ctx.header('x-frame-options', 'DENY').header('content-security-policy', "default-src 'none'")
          return 'own'
        }),
      )

      const res = await built.request('/own')

      expect(res.headers.get('x-frame-options')).toBe('DENY')
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'")
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    })
  })

  describe('Strict-Transport-Security', () => {
    it('goes out on an HTTPS answer: a year, subdomains included', async () => {
      const res = await get(await serve(), 'https://localhost/')

      expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
    })

    it('goes out behind a trusted proxy that ended TLS', async () => {
      const built = createWebApplication()
        .use(helmet())
        .server(() => ({ trustProxy: true }))
        .mount(root())
      app = built
      await built.bootstrap()

      const res = await get(built, 'http://localhost/', { 'x-forwarded-proto': 'https' })

      expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains')
    })

    it('leaves an HSTS header something else wrote on a cleartext answer', async () => {
      const built = createWebApplication()
        .use(helmet())
        .use(laterHook(ctx => void ctx.header('strict-transport-security', 'max-age=31536000')))
        .mount(root())
      app = built
      await built.bootstrap()

      const cleartext = await get(built, 'http://localhost/')
      const secure = await get(built, 'https://localhost/')

      expect(cleartext.headers.get('strict-transport-security')).toBe('max-age=31536000')
      expect(secure.headers.get('strict-transport-security')).toBe('max-age=31536000')
    })

    it('stays off when a client that is no trusted proxy claims HTTPS', async () => {
      const res = await get(await serve(), 'http://localhost/', { 'x-forwarded-proto': 'https' })

      expect(res.headers.get('strict-transport-security')).toBe(null)
    })

    it.each<[string, Parameters<HelmetBuilder['strictTransportSecurity']>[0], string]>([
      ['retracts HSTS with a max-age of zero', { maxAge: 0, includeSubDomains: false }, 'max-age=0'],
      ['asks for preload', { preload: true }, 'max-age=31536000; includeSubDomains; preload'],
      ['writes a lifetime in seconds', { maxAge: 90 * Second }, 'max-age=90; includeSubDomains'],
      ['reads duration text', { maxAge: '10s' }, 'max-age=10; includeSubDomains'],
      ['reads duration text of several units', { maxAge: '1h30m' }, 'max-age=5400; includeSubDomains'],
      [
        'reads whole seconds written as a long fraction',
        { maxAge: '0.05000000000000m' },
        'max-age=3; includeSubDomains',
      ],
      ['retracts HSTS with zero written as text', { maxAge: '0', includeSubDomains: false }, 'max-age=0'],
      [
        'asks for preload with a year written as text',
        { maxAge: '365d', preload: true },
        'max-age=31536000; includeSubDomains; preload',
      ],
    ])('%s', async (_, hsts, value) => {
      const res = await get(await serve(h => h.strictTransportSecurity(hsts)), 'https://localhost/')

      expect(res.headers.get('strict-transport-security')).toBe(value)
    })
  })

  describe('members', () => {
    // Every member on, COEP included, over HTTPS so HSTS goes out too: each `false` has a header to take away.
    const everyOn = (h: HelmetBuilder) => h.config({ crossOriginEmbedderPolicy: true })

    it.each<[string, (h: HelmetBuilder) => HelmetBuilder]>([
      ['content-security-policy', h => h.contentSecurityPolicy(false)],
      ['cross-origin-embedder-policy', h => h.crossOriginEmbedderPolicy(false)],
      ['cross-origin-opener-policy', h => h.crossOriginOpenerPolicy(false)],
      ['cross-origin-resource-policy', h => h.crossOriginResourcePolicy(false)],
      ['origin-agent-cluster', h => h.originAgentCluster(false)],
      ['referrer-policy', h => h.referrerPolicy(false)],
      ['strict-transport-security', h => h.strictTransportSecurity(false)],
      ['x-content-type-options', h => h.xContentTypeOptions(false)],
      ['x-dns-prefetch-control', h => h.xDNSPrefetchControl(false)],
      ['x-download-options', h => h.xDownloadOptions(false)],
      ['x-frame-options', h => h.xFrameOptions(false)],
      ['x-permitted-cross-domain-policies', h => h.xPermittedCrossDomainPolicies(false)],
      ['x-xss-protection', h => h.xXSSProtection(false)],
    ])('writes no %s for false', async (header, off) => {
      const on = await get(await serve(everyOn), 'https://localhost/')
      expect(on.headers.get(header)).not.toBe(null)
      await app?.close()

      const res = await get(await serve(h => off(everyOn(h))), 'https://localhost/')

      expect(res.headers.get(header)).toBe(null)
    })

    it.each<[string, (h: HelmetBuilder) => HelmetBuilder, string]>([
      ['x-frame-options', h => h.xFrameOptions('deny'), 'DENY'],
      [
        'referrer-policy',
        h => h.referrerPolicy(['no-referrer', 'strict-origin-when-cross-origin']),
        'no-referrer, strict-origin-when-cross-origin',
      ],
      ['cross-origin-embedder-policy', h => h.crossOriginEmbedderPolicy(true), 'require-corp'],
      ['x-dns-prefetch-control', h => h.xDNSPrefetchControl('on'), 'on'],
      ['cross-origin-resource-policy', h => h.crossOriginResourcePolicy('same-site'), 'same-site'],
      [
        'cross-origin-opener-policy',
        h => h.crossOriginOpenerPolicy('same-origin-allow-popups'),
        'same-origin-allow-popups',
      ],
      ['x-permitted-cross-domain-policies', h => h.xPermittedCrossDomainPolicies('by-content-type'), 'by-content-type'],
    ])('writes %s as set', async (header, set, value) => {
      const res = await get(await serve(set), 'http://localhost/')

      expect(res.headers.get(header)).toBe(value)
    })

    it('writes Permissions-Policy and Reporting-Endpoints when set', async () => {
      const res = await get(
        await serve(h =>
          h
            .permissionsPolicy({ camera: [], geolocation: ['self', 'https://maps.example'] })
            .reportingEndpoints({ csp: '/reports' }),
        ),
        'http://localhost/',
      )

      expect(res.headers.get('permissions-policy')).toBe('camera=(), geolocation=(self "https://maps.example")')
      expect(res.headers.get('reporting-endpoints')).toBe('csp="/reports"')
    })

    it('points the CSP at a reporting endpoint by its name', async () => {
      const res = await get(
        await serve(h =>
          h.reportingEndpoints({ self: '/reports' }).contentSecurityPolicy({ directives: { reportTo: ['self'] } }),
        ),
        'http://localhost/',
      )

      expect(res.headers.get('reporting-endpoints')).toBe('self="/reports"')
      expect(res.headers.get('content-security-policy')).toBe(`${DEFAULT_CSP}; report-to self`)
    })

    it('writes the report-only CSP instead of the enforced one', async () => {
      const res = await get(await serve(h => h.contentSecurityPolicy({ reportOnly: true })), 'http://localhost/')

      expect(res.headers.get('content-security-policy-report-only')).toBe(DEFAULT_CSP)
      expect(res.headers.get('content-security-policy')).toBe(null)
    })

    it('lets a fluent method replace the member the configuration node set, and keeps the others', async () => {
      const res = await get(
        await serve(h => h.config({ xFrameOptions: 'deny', originAgentCluster: false }).xFrameOptions(true)),
        'http://localhost/',
      )

      expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(res.headers.get('origin-agent-cluster')).toBe(null)
    })
  })

  describe('on a route', () => {
    it("overrides the plugin's members for that route alone", async () => {
      const built = await serve(
        h => h.referrerPolicy('same-origin'),
        new Router('/deny')
          .config({ helmet: { xFrameOptions: 'deny' } })
          .get('/')
          .handler(() => 'deny'),
        root(),
      )

      const deny = await built.request('/deny')
      const other = await built.request('/')

      expect(deny.headers.get('x-frame-options')).toBe('DENY')
      expect(deny.headers.get('referrer-policy')).toBe('same-origin')
      expect(deny.headers.get('x-content-type-options')).toBe('nosniff')
      expect(other.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(other.headers.get('referrer-policy')).toBe('same-origin')
    })

    it('writes no header on a route set to false', async () => {
      const built = await serve(
        undefined,
        new Router('/off')
          .config({ helmet: false })
          .get('/')
          .handler(() => 'off'),
      )

      const res = await built.request('/off')

      for (const name of Object.keys(DEFAULTS)) {
        expect([name, res.headers.get(name)]).toEqual([name, null])
      }
    })

    it('fails start-up for a route setting that is neither an object nor a boolean', async () => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet())
          .mount(
            new Router('/x')
              .config({ helmet: 'x' as never })
              .get('/')
              .handler(() => 'x'),
          ),
      )

      expect(err.message).toContain('Cannot serve "GET /x": its helmet setting must be an object or a boolean')
    })
  })

  describe("a route's CSP over the plugin's", () => {
    // A plugin CSP with directives the defaults lack, so a route that replaced it would lose them.
    const plugin = (h: HelmetBuilder) =>
      h.contentSecurityPolicy({ directives: { workerSrc: ["'self'"], connectSrc: ["'self'", 'https://api.example'] } })
    const PLUGIN_CSP = `${DEFAULT_CSP}; worker-src 'self'; connect-src 'self' https://api.example`

    const routeWith = (csp: unknown, handler: (ctx: IContext) => string = () => 'x') =>
      new Router('/x')
        .config({ helmet: { contentSecurityPolicy: csp as never } })
        .get('/')
        .handler(handler)

    it("turns on nonces for one route and keeps the plugin's directives", async () => {
      const built = await serve(
        plugin,
        routeWith({ nonceDirectives: ['script-src'] }, ctx => cspNonce(ctx)),
        root(),
      )

      const res = await built.request('/x')
      const other = await built.request('/')

      expect(res.headers.get('content-security-policy')).toBe(
        PLUGIN_CSP.replace("script-src 'self';", `script-src 'self' 'nonce-${await res.text()}';`),
      )
      expect(other.headers.get('content-security-policy')).toBe(PLUGIN_CSP)
    })

    it("drops one of the plugin's directives and keeps the others", async () => {
      const built = await serve(plugin, routeWith({ directives: { connectSrc: null } }))

      expect((await built.request('/x')).headers.get('content-security-policy')).toBe(
        `${DEFAULT_CSP}; worker-src 'self'`,
      )
    })

    it("replaces one of the plugin's directives in its place, whichever spelling names it", async () => {
      const built = await serve(plugin, routeWith({ directives: { 'worker-src': ["'none'"] } }))

      expect((await built.request('/x')).headers.get('content-security-policy')).toBe(
        `${DEFAULT_CSP}; worker-src 'none'; connect-src 'self' https://api.example`,
      )
    })

    it("keeps the plugin's directives when the route's are null", async () => {
      const built = await serve(
        plugin,
        new Router('/x')
          .config({ helmet: { contentSecurityPolicy: { directives: null, reportOnly: true } } })
          .get('/')
          .handler(() => 'x'),
      )

      expect((await built.request('/x')).headers.get('content-security-policy-report-only')).toBe(PLUGIN_CSP)
    })

    it('writes the default policy for a route that asks for it with true', async () => {
      const built = await serve(plugin, routeWith(true))

      expect((await built.request('/x')).headers.get('content-security-policy')).toBe(DEFAULT_CSP)
    })

    it.each<[string, (h: HelmetBuilder) => unknown, string | null]>([
      ['off', h => h.contentSecurityPolicy(false), null],
      ['on with its defaults', h => h.contentSecurityPolicy(true), null],
      ['unset', () => undefined, null],
    ])("takes a route's policy as written when the plugin's is %s", async (_, configure) => {
      const built = await serve(h => void configure(h), routeWith({ directives: { workerSrc: ["'none'"] } }))

      expect((await built.request('/x')).headers.get('content-security-policy')).toBe(
        `${DEFAULT_CSP}; worker-src 'none'`,
      )
    })

    it("enforces a route's policy that turns report-only off with a getter", async () => {
      class Enforced {
        get reportOnly(): boolean {
          return false
        }
      }
      const built = await serve(
        h => void h.contentSecurityPolicy({ reportOnly: true, directives: { workerSrc: ["'self'"] } }),
        routeWith(new Enforced()),
      )

      const res = await built.request('/x')

      expect(res.headers.get('content-security-policy')).toBe(`${DEFAULT_CSP}; worker-src 'self'`)
      expect(res.headers.get('content-security-policy-report-only')).toBe(null)
    })

    // A guard: it holds before and after the overlay.
    it("takes a route's policy that starts from nothing as it is", async () => {
      const built = await serve(plugin, routeWith({ useDefaults: false, directives: { defaultSrc: ["'none'"] } }))

      expect((await built.request('/x')).headers.get('content-security-policy')).toBe("default-src 'none'")
    })

    it('still refuses one directive written twice in the route', async () => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet(plugin))
          .mount(routeWith({ directives: { scriptSrc: ["'self'"], 'script-src': ["'self'"] } })),
      )

      expect(err.message).toContain('Cannot serve "GET /x": directive "script-src" is written twice')
    })
  })

  describe('points a helmet-style setting at its spelling', () => {
    it.each<[string, (h: HelmetBuilder) => unknown, string[], string[]]>([
      ...(
        [
          ['hsts', 'strictTransportSecurity'],
          ['frameguard', 'xFrameOptions'],
          ['noSniff', 'xContentTypeOptions'],
          ['dnsPrefetchControl', 'xDnsPrefetchControl'],
          ['ieNoOpen', 'xDownloadOptions'],
          ['permittedCrossDomainPolicies', 'xPermittedCrossDomainPolicies'],
          ['xssFilter', 'xXssProtection'],
        ] as const
      ).map(([old, now]): [string, (h: HelmetBuilder) => unknown, string[], string[]] => [
        `helmet's "${old}"`,
        h => h.config({ [old]: true } as never),
        [`"${old}" is helmet's older name for "${now}"`, `Write "${now}"`],
        [],
      ]),
      [
        "helmet's hsts, whose maxAge is in seconds",
        h => h.config({ hsts: { maxAge: 31536000 } } as never),
        ["maxAge is a Duration in milliseconds, such as 365 * Day, or duration text, such as '365d'"],
        [],
      ],
      [
        'xPoweredBy',
        h => h.config({ xPoweredBy: false } as never),
        ['Caffeine sends no X-Powered-By', 'Leave "xPoweredBy" out'],
        [],
      ],
      [
        'hidePoweredBy',
        h => h.config({ hidePoweredBy: true } as never),
        ['Caffeine sends no X-Powered-By', 'Leave "hidePoweredBy" out'],
        [],
      ],
      [
        "helmet's { policy } object, through a setter",
        h => h.crossOriginOpenerPolicy({ policy: 'same-origin' } as never),
        [
          `"crossOriginOpenerPolicy" takes the token itself, not helmet's { policy } object`,
          `Write "crossOriginOpenerPolicy: 'same-origin'"`,
        ],
        [],
      ],
      [
        "helmet's { action } object, in helmet's upper case",
        h => h.config({ xFrameOptions: { action: 'DENY' } } as never),
        [`"xFrameOptions" takes the token itself, not helmet's { action } object`, `Write "xFrameOptions: 'deny'"`],
        [],
      ],
      [
        "helmet's { allow } object",
        h => h.config({ xDnsPrefetchControl: { allow: true } } as never),
        [`not helmet's { allow } object`, `Write "xDnsPrefetchControl: 'on'"`],
        [],
      ],
      [
        "helmet's { permittedPolicies } object",
        h => h.config({ xPermittedCrossDomainPolicies: { permittedPolicies: 'none' } } as never),
        [`not helmet's { permittedPolicies } object`, `Write "xPermittedCrossDomainPolicies: 'none'"`],
        [],
      ],
      [
        "helmet's referrer { policy } list",
        h => h.config({ referrerPolicy: { policy: ['no-referrer', 'origin'] } } as never),
        [`not helmet's { policy } object`, `Write "referrerPolicy: ['no-referrer', 'origin']"`],
        [],
      ],
      [
        "helmet's { policy } object for Cross-Origin-Embedder-Policy",
        h => h.config({ crossOriginEmbedderPolicy: { policy: 'require-corp' } } as never),
        [`Write "crossOriginEmbedderPolicy: 'require-corp'"`],
        [],
      ],
      [
        "helmet's { policy } object for Cross-Origin-Resource-Policy",
        h => h.config({ crossOriginResourcePolicy: { policy: 'same-site' } } as never),
        [`Write "crossOriginResourcePolicy: 'same-site'"`],
        [],
      ],
      [
        "helmet's { allow: false } object",
        h => h.config({ xDnsPrefetchControl: { allow: false } } as never),
        [`Write "xDnsPrefetchControl: 'off'"`],
        [],
      ],
      [
        "helmet's referrer { policy } token",
        h => h.config({ referrerPolicy: { policy: 'origin' } } as never),
        [`not helmet's { policy } object`, `Write "referrerPolicy: 'origin'"`],
        [],
      ],
      // Guards: a wrapped value that is no token of the member gets the plain refusal.
      [
        'a wrapped referrer list with a token the member does not take',
        h => h.config({ referrerPolicy: { policy: ['origin', 'bogus'] } } as never),
        ['"referrerPolicy" must name'],
        ['takes the token itself'],
      ],
      [
        'a wrapped token the member does not take',
        h => h.config({ crossOriginOpenerPolicy: { policy: 'bogus' } } as never),
        ['"crossOriginOpenerPolicy" must be one of same-origin'],
        ['takes the token itself'],
      ],
      [
        "another member's wrapper",
        h => h.config({ xFrameOptions: { policy: 'deny' } } as never),
        ['"xFrameOptions" must be one of deny, sameorigin'],
        ['takes the token itself'],
      ],
    ])('%s', async (_, configure, present, absent) => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet(h => void configure(h)))
          .mount(root()),
      )

      for (const text of present) {
        expect(err.message).toContain(text)
      }
      for (const text of absent) {
        expect(err.message).not.toContain(text)
      }
    })

    it('points a route at the spelling too', async () => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet())
          .mount(
            new Router('/x')
              .config({ helmet: { frameguard: true } as never })
              .get('/')
              .handler(() => 'x'),
          ),
      )

      expect(err.message).toContain(`Cannot serve "GET /x": "frameguard" is helmet's older name for "xFrameOptions"`)
    })
  })

  describe('opt-in, with global(false)', () => {
    const routes = () => [
      new Router('/on')
        .config({ helmet: true })
        .get('/')
        .handler(() => 'on'),
      new Router('/tuned')
        .config({ helmet: { xFrameOptions: 'deny' } })
        .get('/')
        .handler(() => 'tuned'),
      new Router('/plain').get('/').handler(() => 'plain'),
    ]

    it.each<[string, (h: HelmetBuilder) => unknown]>([
      ['the setter', h => h.global(false)],
      ['the configuration node', h => h.config({ global: false })],
    ])('writes only on the routes that ask, set by %s', async (_, configure) => {
      const built = await serve(h => void configure(h), ...routes())

      const on = await built.request('/on')
      const tuned = await built.request('/tuned')
      const plain = await built.request('/plain')
      const missing = await built.request('/missing')

      expect(on.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(on.headers.get('content-security-policy')).toBe(DEFAULT_CSP)
      expect(tuned.headers.get('x-frame-options')).toBe('DENY')
      for (const res of [plain, missing]) {
        expect(res.headers.get('x-frame-options')).toBe(null)
        expect(res.headers.get('content-security-policy')).toBe(null)
      }
    })

    it.each<[string, (h: HelmetBuilder) => unknown]>([
      ['setter after the node', h => h.config({ global: false }).global(true)],
      ['setter before the node', h => h.global(true).config({ global: false })],
    ])('lets the setter win over the configuration node, %s', async (_, configure) => {
      const built = await serve(h => void configure(h), ...routes())

      expect((await built.request('/plain')).headers.get('x-frame-options')).toBe('SAMEORIGIN')
    })

    it('fails start-up for a global that is not a boolean', async () => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet(h => void h.config({ global: 'no' } as never)))
          .mount(root()),
      )

      expect(err.message).toContain('Cannot build helmet(): "global" must be true or false')
    })

    it('fails start-up for global on a route', async () => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet())
          .mount(
            new Router('/x')
              .config({ helmet: { global: false } as never })
              .get('/')
              .handler(() => 'x'),
          ),
      )

      expect(err.message).toContain('Cannot serve "GET /x": "global" is not a helmet() setting')
    })

    it.each<[string, () => HTTPPlugin, () => HTTPPlugin]>([
      ['an opt-in server with a router policy', () => helmet(h => h.global(false)), () => helmet()],
      ['a server policy with an opt-in router', () => helmet(), () => helmet(h => h.global(false))],
    ])('starts with a route set to false under two policies: %s', async (_, server, router) => {
      const built = createWebApplication()
        .use(server())
        .mount(
          new Router('/r')
            .use(router())
            .config({ helmet: false })
            .get('/')
            .handler(() => 'r'),
        )
      app = built
      await built.bootstrap()

      const res = await built.request('/r')

      expect(res.headers.get('x-frame-options')).toBe(null)
      expect(res.headers.get('content-security-policy')).toBe(null)
    })

    it.each<[string, HTTPPlugin, HTTPPlugin]>([
      ['an opt-in server with a router policy', helmet(h => h.global(false)), helmet()],
      ['a server policy with an opt-in router', helmet(), helmet(h => h.global(false))],
    ])('leaves a route it does not cover to another policy: %s', async (_, server, router) => {
      const built = createWebApplication()
        .use(server)
        .mount(
          new Router('/r')
            .use(router)
            .get('/')
            .handler(() => 'r'),
        )
      app = built
      await built.bootstrap()

      expect((await built.request('/r')).headers.get('x-frame-options')).toBe('SAMEORIGIN')
    })
  })

  describe('on a router', () => {
    it("covers that router's routes alone", async () => {
      const built = createWebApplication().mount(
        new Router('/in')
          .use(helmet())
          .get('/')
          .handler(() => 'in'),
        new Router('/out').get('/').handler(() => 'out'),
      )
      app = built
      await built.bootstrap()

      const inside = await built.request('/in')
      const outside = await built.request('/out')
      const missing = await built.request('/missing')

      expect(inside.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(outside.headers.get('x-frame-options')).toBe(null)
      expect(missing.headers.get('x-frame-options')).toBe(null)
    })

    it('fails start-up beside a server policy over the same route', async () => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet())
          .mount(
            new Router('/twice')
              .use(helmet())
              .get('/')
              .handler(() => 'x'),
          ),
      )

      expect(err.message).toContain('Cannot serve "GET /twice": it is covered by two helmet() policies')
    })
  })

  describe('refuses at start-up', () => {
    it.each<[string, (h: HelmetBuilder) => unknown, string]>([
      ['an unknown member', h => h.config({ nope: true } as never), '"nope" is not a helmet() setting'],
      [
        'a token outside the member',
        h => h.crossOriginOpenerPolicy('nope' as never),
        '"crossOriginOpenerPolicy" must be one of same-origin',
      ],
      [
        'an HSTS lifetime that is not whole seconds',
        h => h.strictTransportSecurity({ maxAge: 1500 * Millisecond }),
        'maxAge "1.5s" is not whole seconds',
      ],
      [
        'a negative HSTS lifetime',
        h => h.strictTransportSecurity({ maxAge: -1 * Second }),
        '"maxAge" must be a duration of zero or more',
      ],
      [
        "helmet's seconds written as text",
        h => h.strictTransportSecurity({ maxAge: '31536000' }),
        'Strict-Transport-Security\'s maxAge "31536000" is not a duration',
      ],
      [
        'text that is no duration',
        h => h.strictTransportSecurity({ maxAge: 'a year' }),
        'Strict-Transport-Security\'s maxAge "a year" is not a duration',
      ],
      [
        'duration text past the longest span',
        h => h.strictTransportSecurity({ maxAge: '999999d' }),
        'maxAge "999999d" is not a duration: duration text is numbers with units, ns to d, spanning a nanosecond to about 292 years, or 0',
      ],
      [
        'duration text that is not zero but reads as 0, which would retract HSTS',
        h => h.strictTransportSecurity({ maxAge: '0.1ns' }),
        'maxAge "0.1ns" is not a duration: duration text is numbers with units, ns to d, spanning a nanosecond to about 292 years, or 0',
      ],
      [
        'negative duration text',
        h => h.strictTransportSecurity({ maxAge: '-1s' }),
        '"maxAge" must be a duration of zero or more',
      ],
      [
        'duration text that is not whole seconds',
        h => h.strictTransportSecurity({ maxAge: '1500ms' }),
        'maxAge "1.5s" is not whole seconds',
      ],
      [
        'preload under a year written as text',
        h => h.strictTransportSecurity({ preload: true, maxAge: '30d' }),
        'asks for preload with maxAge',
      ],
      [
        'preload without subdomains',
        h => h.strictTransportSecurity({ preload: true, includeSubDomains: false }),
        'preload without includeSubDomains',
      ],
      [
        'preload under a year',
        h => h.strictTransportSecurity({ preload: true, maxAge: 30 * Day }),
        'asks for preload with maxAge',
      ],
      ['an empty Referrer-Policy', h => h.referrerPolicy([]), '"referrerPolicy" names no policy'],
    ])('%s', async (_, configure, reason) => {
      const err = await refusalAtStart(() =>
        createWebApplication()
          .use(helmet(h => void configure(h)))
          .mount(root()),
      )

      expect(err.message).toContain(`Cannot build helmet(): `)
      expect(err.message).toContain(reason)
    })
  })

  describe('cspNonce()', () => {
    const nonced = (h: HelmetBuilder) => h.contentSecurityPolicy({ nonceDirectives: ['script-src'] })
    const caught = (ctx: IContext) => {
      try {
        cspNonce(ctx)
        return 'none'
      } catch (err) {
        return err instanceof ErrConfiguration ? err.code : 'other'
      }
    }

    it('gives a request one nonce, carried by the CSP, and keeps the answer out of caches', async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(ctx => `${cspNonce(ctx)},${cspNonce(ctx)}`),
      )

      const res = await built.request('/page')
      const [first, second] = (await res.text()).split(',')

      expect(first).toBe(second)
      expect(first).toMatch(/^[A-Za-z0-9+/]{22}==$/)
      expect(res.headers.get('content-security-policy')).toBe(
        DEFAULT_CSP.replace("script-src 'self';", `script-src 'self' 'nonce-${first}';`),
      )
      expect(res.headers.get('cache-control')).toBe('no-store')
    })

    it('gives every request a nonce of its own', async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(ctx => cspNonce(ctx)),
      )

      const first = await (await built.request('/page')).text()
      const second = await (await built.request('/page')).text()

      expect(first).not.toBe(second)
    })

    it("leaves the answer's own Cache-Control", async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(ctx => {
          ctx.header('cache-control', 'private')
          return cspNonce(ctx)
        }),
      )

      expect((await built.request('/page')).headers.get('cache-control')).toBe('private')
    })

    it('keeps a nonced answer out of caches when the handler writes its own CSP', async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(ctx => {
          const nonce = cspNonce(ctx)
          ctx.header('content-security-policy', `script-src 'nonce-${nonce}'`)
          return nonce
        }),
      )

      const res = await built.request('/page')
      const nonce = await res.text()

      expect(res.headers.get('content-security-policy')).toBe(`script-src 'nonce-${nonce}'`)
      expect(res.headers.get('cache-control')).toBe('no-store')
    })

    it('writes the policy without a nonce, and no Cache-Control, for a request that took none', async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(() => 'plain'),
      )

      const res = await built.request('/page')

      expect(res.headers.get('content-security-policy')).toBe(DEFAULT_CSP)
      expect(res.headers.get('cache-control')).toBe(null)
    })

    it('writes no CSP on a 304, so a cache keeps the one stored with the page', async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(ctx => {
          cspNonce(ctx)
          ctx.status(304).body()
        }),
      )

      const res = await built.request('/page')

      expect(res.status).toBe(304)
      expect(res.headers.get('content-security-policy')).toBe(null)
      expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    })

    it('writes no CSP on a 304 whose handler took no nonce', async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(ctx => void ctx.status(304).body()),
      )

      const res = await built.request('/page')

      expect(res.status).toBe(304)
      expect(res.headers.get('content-security-policy')).toBe(null)
    })

    it('writes no CSP on a 304 a later hook made of a nonced answer', async () => {
      const built = createWebApplication()
        .use(helmet(nonced))
        .use(laterHook(ctx => void ctx.status(304)))
        .mount(new Router('/page').get('/').handler(ctx => cspNonce(ctx)))
      app = built
      await built.bootstrap()

      const res = await built.request('/page')

      expect(res.status).toBe(304)
      expect(res.headers.get('content-security-policy')).toBe(null)
      expect(res.headers.get('cache-control')).toBe('no-store')
    })

    it('keeps a nonced answer out of a cache whose hook runs after the handler', async () => {
      const built = createWebApplication()
        .use(helmet(nonced))
        .use(laterHook(ctx => void ctx.header('x-cache-control-seen', ctx.getHeader('cache-control') ?? 'none')))
        .mount(new Router('/page').get('/').handler(ctx => cspNonce(ctx)))
      app = built
      await built.bootstrap()

      const res = await built.request('/page')

      expect(res.headers.get('x-cache-control-seen')).toBe('no-store')
    })

    it("takes away the handler's own CSP on a 304 of a nonce route", async () => {
      const built = await serve(
        nonced,
        new Router('/page').get('/').handler(ctx => {
          ctx.header('content-security-policy', `script-src 'nonce-${cspNonce(ctx)}'`)
          ctx.status(304).body()
        }),
      )

      const res = await built.request('/page')

      expect(res.status).toBe(304)
      expect(res.headers.get('content-security-policy')).toBe(null)
    })

    it("carries a nonce a route's own send hook took", async () => {
      const built = await serve(
        nonced,
        new Router('/page')
          .get('/')
          .onSend(ctx => void ctx.header('x-nonce', cspNonce(ctx)))
          .handler(() => 'page'),
      )

      const res = await built.request('/page')
      const nonce = res.headers.get('x-nonce')

      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/)
      expect(res.headers.get('content-security-policy')).toContain(`script-src 'self' 'nonce-${nonce}'`)
      expect(res.headers.get('cache-control')).toBe('no-store')
    })

    it('takes a nonce directive named in camelCase', async () => {
      const built = await serve(
        h => h.contentSecurityPolicy({ nonceDirectives: ['scriptSrc'] }),
        new Router('/page').get('/').handler(ctx => cspNonce(ctx)),
      )

      const res = await built.request('/page')

      expect(res.headers.get('content-security-policy')).toContain(`script-src 'self' 'nonce-${await res.text()}'`)
    })

    it('fails on a route whose policy names no nonce directive', async () => {
      const built = await serve(undefined, new Router('/page').get('/').handler(caught))

      expect(await (await built.request('/page')).text()).toBe('ERR_CONFIGURATION')
    })

    it('takes a route with a typed query', async () => {
      const built = await serve(
        nonced,
        new Router('/typed')
          .get('/')
          .schema({ querystring: $t.Object({ n: $t.Integer() }) })
          .handler(ctx => cspNonce(ctx)),
      )

      const res = await built.request('/typed?n=1')

      expect(res.headers.get('content-security-policy')).toContain(`'nonce-${await res.text()}'`)
    })

    describe('on a request no route matched', () => {
      @Catch(ErrHTTPNotFound)
      class NotFoundPage implements ErrorHandler<ErrHTTPNotFound> {
        handle(ctx: IContext) {
          ctx.status(404)
          return caught(ctx) === 'none' ? cspNonce(ctx) : caught(ctx)
        }
      }

      const notFound = (plugin?: ReturnType<typeof helmet>) => {
        let built = createWebApplication().errorHandling(e => e.globalHandlers(NotFoundPage))
        if (plugin !== undefined) {
          built = built.use(plugin)
        }
        return built.mount(root())
      }

      it("takes the server policy's nonce", async () => {
        const built = notFound(helmet(nonced))
        app = built
        await built.bootstrap()

        const res = await built.request('/missing')
        const nonce = await res.text()

        expect(res.status).toBe(404)
        expect(res.headers.get('content-security-policy')).toContain(`script-src 'self' 'nonce-${nonce}'`)
      })

      it('fails when the server policy names no nonce directive', async () => {
        const built = notFound(helmet())
        app = built
        await built.bootstrap()

        expect(await (await built.request('/missing')).text()).toBe('ERR_CONFIGURATION')
      })

      it('fails with no helmet() at all', async () => {
        const built = notFound()
        app = built
        await built.bootstrap()

        expect(await (await built.request('/missing')).text()).toBe('ERR_CONFIGURATION')
      })
    })
  })
})
