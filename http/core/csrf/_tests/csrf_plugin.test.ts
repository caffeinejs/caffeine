import { newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { newNoopLogger, type LogFn, type Logger } from '@caffeinejs/application/logger'
import { $t } from '@caffeinejs/application/schema'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../../../application.js'
import {
  AuthenticateResult,
  Authentication,
  AuthenticationTicket,
  Authorization,
  BaseAuthenticationHandler,
  Catch,
  Claim,
  Controller,
  CSRFExempt,
  ErrCSRFCrossOrigin,
  Identity,
  Post,
  Principal,
  type ActionResult,
  type IContext,
  type CSRFBuilder,
  type ErrorHandler,
  type OriginPredicate,
  type WebApplication,
  Router,
} from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { type HTTPPlugin, type HTTPSetupContext } from '../../../plugin.js'
import { authentication } from '../../security/security.js'
import { csrf } from '../csrf.js'

/** The application logger, recording each warning into `logged` as `{ ...fields, level: 40, msg }`. */
function warnTo(logged: Array<Record<string, unknown>>): Logger {
  const warn = ((obj: unknown, msg?: string) => {
    const [fields, text] = typeof obj === 'string' ? [{}, obj] : [obj as Record<string, unknown>, msg ?? '']
    logged.push({ ...fields, level: 40, msg: text })
  }) as LogFn
  const logger: Logger = { ...newNoopLogger(), warn, child: () => logger }
  return logger
}

// What the framework adds to every problem it sends. The values are pinned where they are what a test is about.
const STAMPED = { correlation_id: expect.stringMatching(/^req-/), timestamp: expect.any(String) }

/**
 * The `csrf()` plugin on a server: what it refuses, what it lets through, and what leaves a route out of it.
 *
 * The header sets are what a browser sends, so a vector that fails here would fail for a real page. `app.request`
 * arrives at `localhost`, which is what a same-origin `Origin` names.
 */

/** `fetch()` from a page this application served: what every browser since 2023 sends. */
const SAME_ORIGIN: Record<string, string> = {
  origin: 'http://localhost',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
}

/** A form on another site posting here. */
const CROSS_SITE: Record<string, string> = {
  origin: 'https://evil.example',
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
}

/** A page on a sibling subdomain. */
const SAME_SITE: Record<string, string> = {
  origin: 'http://blog.localhost',
  'sec-fetch-site': 'same-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
}

/** curl's defaults, which are also what most HTTP client libraries send. */
const CURL: Record<string, string> = { accept: '*/*', 'user-agent': 'curl/8.7.1' }

/** A browser from before Fetch Metadata: an Origin and nothing else. */
const oldBrowser = (origin: string): Record<string, string> => ({ origin })

const listener = { host: '127.0.0.1', port: 0 }

const ok = () => ({ ok: true })

/** `GET` and `POST /echo`. */
const echo = () => new Router('/echo').get('/', ok).post('/', ok)

interface Requesting {
  request(url: string, init?: RequestInit): Promise<Response>
}

function post(app: Requesting, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return app.request(path, { method: 'POST', headers })
}

/** The standard problem a refusal renders, which carries no header value. */
async function expectRefused(res: Response): Promise<void> {
  expect(res.status).toBe(403)

  const text = await res.text()
  expect(JSON.parse(text)).toEqual({
    type: 'about:blank',
    title: 'Forbidden',
    status: 403,
    detail: 'Cannot accept the request: it is cross-origin',
    code: 'ERR_CSRF_CROSS_ORIGIN',
    ...STAMPED,
  })
  expect(text).not.toContain('evil.example')
}

describe('csrf()', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  async function ready<A extends { bootstrap(): Promise<unknown>; close(): Promise<unknown> }>(app: A): Promise<A> {
    close = () => app.close()
    await app.bootstrap()
    return app
  }

  async function running<A extends { run(): Promise<unknown>; close(): Promise<unknown> }>(app: A): Promise<A> {
    close = () => app.close()
    await app.run()
    return app
  }

  describe('at start-up', () => {
    it('refuses a trusted origin that is not one, naming it', async () => {
      const app = createWebApplication({ adapter: adapter() }).use(
        csrf(c => c.trustedOrigins('https://admin.example/app')),
      )
      close = () => app.close().catch(() => undefined)

      await expect(app.bootstrap()).rejects.toMatchObject({
        code: 'ERR_CSRF_CONFIGURATION',
        message: expect.stringContaining('"https://admin.example/app"'),
      })
    })

    // Every declared path gets a missing leading "/": the exclusion covers the route it names.
    it('adds a missing leading slash to an excluded path', async () => {
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.exclude('webhooks')))
          .mount(new Router('/webhooks').post('/x', ok)),
      )

      expect((await post(app, '/webhooks/x', CROSS_SITE)).status).toBe(200)
    })

    // A path is matched after the base path is taken off, so one written from the base path would match nothing.
    it('refuses an excluded path written from the base path, naming the path to write instead', async () => {
      const app = createWebApplication({ adapter: adapter() }).use(csrf(c => c.exclude('~/webhooks')))
      close = () => app.close().catch(() => undefined)

      await expect(app.bootstrap()).rejects.toMatchObject({
        code: 'ERR_CSRF_CONFIGURATION',
        message: expect.stringContaining('Write it as "/webhooks"'),
      })
    })

    // Without its "~", "~/" is the root, which is refused too: the advice is the root's own, not to write "/".
    it('refuses "~/" with what to do instead of excluding every route', async () => {
      const app = createWebApplication({ adapter: adapter() }).use(csrf(c => c.exclude('~/')))
      close = () => app.close().catch(() => undefined)

      const err = (await app.bootstrap().catch((failure: unknown) => failure)) as Error

      expect([
        (err as Error & { code?: string }).code,
        err.message.includes('Turn the check off with enabled(false)'),
        err.message.includes('Write it as'),
      ]).toEqual(['ERR_CSRF_CONFIGURATION', true, false])
    })

    // Every route sits under `/`, so excluding it turns the check off without saying so; `CSRF__EXCLUDE__0=/`
    // would do it from the environment.
    it.each([
      ['written in code', (c: CSRFBuilder) => c.exclude('/')],
      ['read from the configuration', (c: CSRFBuilder) => c.config({ exclude: ['/'] })],
    ])('refuses to exclude "/", %s, which would leave every route unprotected', async (_label, configure) => {
      const app = createWebApplication({ adapter: adapter() }).use(csrf(configure))
      close = () => app.close().catch(() => undefined)

      await expect(app.bootstrap()).rejects.toMatchObject({
        code: 'ERR_CSRF_CONFIGURATION',
        message: expect.stringContaining('Cannot exclude "/" from cross-origin protection: it covers every route'),
      })
    })

    // An environment variable can turn the check off; that is said once, as the server starts, not found out later.
    it('says once, as the server starts, that it is turned off', async () => {
      const logged: Array<Record<string, unknown>> = []

      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .logger(b => b.use(warnTo(logged)))
          .use(csrf(c => c.enabled(false).name('api')))
          .mount(echo()),
      )
      await post(app, '/echo', CROSS_SITE)
      await post(app, '/echo', CROSS_SITE)

      expect(logged.filter(entry => entry.msg === 'Cross-origin protection is turned off')).toEqual([
        expect.objectContaining({ level: 40, plugin: 'caffeine-csrf:api' }),
      ])
    })

    // Two plugins on one chain check every request twice: the user's to decide, so both register and each refuses
    // what the other's exclusion lets through.
    it('registers a second plugin under the same name, and both check a request', async () => {
      const twice = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.exclude('/a')))
          .use(csrf(c => c.exclude('/b')))
          .mount(new Router('/a').post('/', ok), new Router('/b').post('/', ok), new Router('/c').post('/', ok)),
      )

      const statuses = await Promise.all(
        ['/a', '/b', '/c'].map(async path => (await post(twice, path, CROSS_SITE)).status),
      )
      expect(statuses).toEqual([403, 403, 403])
      expect((await post(twice, '/c', SAME_ORIGIN)).status).toBe(200)
    })
  })

  describe('on the application server', () => {
    it('lets a same-origin request through, and sets no cookie doing so', async () => {
      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))
      const res = await post(app, '/echo', SAME_ORIGIN)

      expect(res.status).toBe(200)
      expect(res.headers.getSetCookie()).toEqual([])
    })

    it('refuses a cross-site request with a 403 that names no origin', async () => {
      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))

      await expectRefused(await post(app, '/echo', CROSS_SITE))
    })

    // A sibling subdomain is where a cookie-tossing or a compromised blog lives.
    it('refuses a same-site request', async () => {
      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))

      expect((await post(app, '/echo', SAME_SITE)).status).toBe(403)
    })

    // Neither header is a client that is no browser, carrying no cookies of a victim: let through, as Go does.
    it('lets a request through that carries neither Sec-Fetch-Site nor Origin', async () => {
      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))

      expect((await post(app, '/echo', CURL)).status).toBe(200)
      expect((await post(app, '/echo')).status).toBe(200)
    })

    it('judges a browser without Fetch Metadata by its Origin against the host', async () => {
      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))

      expect((await post(app, '/echo', oldBrowser('http://localhost'))).status).toBe(200)
      expect((await post(app, '/echo', oldBrowser('https://evil.example'))).status).toBe(403)
      expect((await post(app, '/echo', oldBrowser('null'))).status).toBe(403)
    })

    // A safe method changes nothing, so a cross-site GET is a link, and HEAD and OPTIONS are what a browser sends
    // before a request, not the request.
    it('never refuses a safe method', async () => {
      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))

      expect((await app.request('/echo', { headers: CROSS_SITE })).status).toBe(200)
      expect((await app.request('/echo', { method: 'HEAD', headers: CROSS_SITE })).status).toBe(200)
      expect((await app.request('/echo', { method: 'OPTIONS', headers: CROSS_SITE })).status).not.toBe(403)
    })

    // A URL nothing matched is not a route: there is nothing to protect, and it answers as it always did.
    it('leaves a URL no route matched to the not-found handler', async () => {
      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))
      const res = await post(app, '/nothing-here', CROSS_SITE)

      expect(res.status).toBe(404)
      expect(await res.json()).toMatchObject({ code: 'ERR_HTTP_NOT_FOUND' })
    })

    it('lets a cross-site request through from a trusted origin, on an exact match', async () => {
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.trustedOrigins('https://admin.example')))
          .mount(echo()),
      )

      expect((await post(app, '/echo', { ...CROSS_SITE, origin: 'https://admin.example' })).status).toBe(200)
      expect((await post(app, '/echo', { ...CROSS_SITE, origin: 'https://admin.example:8443' })).status).toBe(403)
      expect((await post(app, '/echo', oldBrowser('https://admin.example'))).status).toBe(200)
    })

    it('registers nothing when turned off', async () => {
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.enabled(false)))
          .mount(echo()),
      )

      expect((await post(app, '/echo', CROSS_SITE)).status).toBe(200)
    })

    it('reads its block from the configuration tree, lets a fluent method win over it, and asks a check beside it', async () => {
      const schema = $t.Object({
        app: $t.Object({
          csrf: $t.Object({
            enabled: $t.Optional($t.Boolean()),
            trustedOrigins: $t.Optional($t.Array($t.String())),
            exclude: $t.Optional($t.Array($t.String())),
          }),
        }),
      })
      const conf = newConfiguration(schema)
        .source(new InlineConfigSource({ app: { csrf: { trustedOrigins: ['https://admin.example'] } } }))
        .build().config

      const configured = await ready(
        createWebApplication({ adapter: adapter(), config: conf })
          .use(csrf((c, { config }) => c.config(config.app.csrf)))
          .mount(echo()),
      )
      expect((await post(configured, '/echo', { ...CROSS_SITE, origin: 'https://admin.example' })).status).toBe(200)
      await close?.()

      const overridden = await ready(
        createWebApplication({ adapter: adapter(), config: conf })
          .use(csrf((c, { config }) => c.config(config.app.csrf).trustedOrigins('https://other.example')))
          .mount(echo()),
      )
      expect((await post(overridden, '/echo', { ...CROSS_SITE, origin: 'https://admin.example' })).status).toBe(403)
      expect((await post(overridden, '/echo', { ...CROSS_SITE, origin: 'https://other.example' })).status).toBe(200)
      await close?.()

      // A check is code, never configuration: the block's list and the check both stand.
      const checked = await ready(
        createWebApplication({ adapter: adapter(), config: conf })
          .use(
            csrf((c, { config }) =>
              c.config(config.app.csrf).trustOrigin((_ctx, { hostname }) => hostname === 'partner.example'),
            ),
          )
          .mount(echo()),
      )
      expect((await post(checked, '/echo', { ...CROSS_SITE, origin: 'https://admin.example' })).status).toBe(200)
      expect((await post(checked, '/echo', { ...CROSS_SITE, origin: 'https://partner.example' })).status).toBe(200)
    })
  })

  describe('behind a proxy', () => {
    const forwarded = (origin: string, host: string): Record<string, string> => ({ origin, 'x-forwarded-host': host })

    // The host an Origin is compared with is the one the server trusts: a forwarding header counts only under
    // `trustProxy`, or a client could name the host it would like to be compared with.
    it('compares the Origin with the forwarded host only under trustProxy', async () => {
      const bare = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))
      expect((await post(bare, '/echo', forwarded('https://proxied.example', 'proxied.example'))).status).toBe(403)
      await close?.()

      const trusting = await ready(
        createWebApplication({ adapter: adapter() })
          .server(() => ({ trustProxy: true }))
          .use(csrf())
          .mount(echo()),
      )
      expect((await post(trusting, '/echo', forwarded('https://proxied.example', 'proxied.example'))).status).toBe(200)
    })

    // Known HTTPS and an `http:` Origin is a page over plain HTTP posting to the secure site.
    it('refuses an http: Origin on a request a trusted proxy says came over HTTPS', async () => {
      const downgrade = { origin: 'http://localhost', 'x-forwarded-proto': 'https' }

      const bare = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(echo()))
      expect((await post(bare, '/echo', downgrade)).status).toBe(200)
      await close?.()

      const trusting = await ready(
        createWebApplication({ adapter: adapter() })
          .server(() => ({ trustProxy: true }))
          .use(csrf())
          .mount(echo()),
      )
      expect((await post(trusting, '/echo', downgrade)).status).toBe(403)
    })

    // `HTTPS` from a proxy is HTTPS: for the downgrade rule, and for the port the scheme implies on the Host.
    it('reads the scheme a trusted proxy wrote, in any case', async () => {
      const proxied = (origin: string, host: string) => ({ origin, host, 'x-forwarded-proto': 'HTTPS' })
      const trusting = await ready(
        createWebApplication({ adapter: adapter() })
          .server(() => ({ trustProxy: true }))
          .use(csrf())
          .mount(echo()),
      )

      expect((await post(trusting, '/echo', proxied('http://app.example', 'app.example'))).status).toBe(403)
      expect((await post(trusting, '/echo', proxied('https://app.example', 'app.example:443'))).status).toBe(200)
    })
  })

  describe('exemptions', () => {
    it('leaves a method marked @CSRFExempt() alone, and no other', async () => {
      @Controller('/csrf-exempt-method')
      class HooksController {
        @Post('/hook')
        @CSRFExempt()
        hook() {
          return ok()
        }

        @Post('/guarded')
        guarded() {
          return ok()
        }
      }
      void [HooksController]

      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()))

      expect((await post(app, '/csrf-exempt-method/hook', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/csrf-exempt-method/guarded', CROSS_SITE)).status).toBe(403)
    })

    it('leaves every method of a controller marked @CSRFExempt() alone', async () => {
      @CSRFExempt()
      @Controller('/csrf-exempt-class')
      class WebhooksController {
        @Post('/stripe')
        stripe() {
          return ok()
        }

        @Post('/github')
        github() {
          return ok()
        }
      }
      void [WebhooksController]

      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()))

      expect((await post(app, '/csrf-exempt-class/stripe', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/csrf-exempt-class/github', CROSS_SITE)).status).toBe(200)
    })

    // A method added to an exempt controller is exempt with it, so the one that rotates the receiver's secret has to
    // be able to say it is not.
    it('keeps a method marked @CSRFExempt(false) protected in a controller marked @CSRFExempt()', async () => {
      @CSRFExempt()
      @Controller('/csrf-exempt-but-one')
      class ReceiverController {
        @Post('/deliveries')
        deliveries() {
          return ok()
        }

        @CSRFExempt(false)
        @Post('/secret')
        rotate() {
          return ok()
        }
      }
      void [ReceiverController]

      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()))

      expect((await post(app, '/csrf-exempt-but-one/deliveries', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/csrf-exempt-but-one/secret', CROSS_SITE)).status).toBe(403)
    })

    it('keeps a method marked @CSRFExempt(false) protected under an excluded prefix', async () => {
      @Controller('/csrf-excluded-but-one')
      class SettingsController {
        @Post('/provider')
        provider() {
          return ok()
        }

        @CSRFExempt(false)
        @Post('/settings')
        settings() {
          return ok()
        }
      }
      void [SettingsController]

      const app = await ready(
        createWebApplication({ adapter: adapter() }).use(csrf(c => c.exclude('/csrf-excluded-but-one'))),
      )

      expect((await post(app, '/csrf-excluded-but-one/provider', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/csrf-excluded-but-one/settings', CROSS_SITE)).status).toBe(403)
    })

    // A route's own mark is the more specific word: an application route under a prefix excluded for somebody
    // else's routes stays protected when it says so.
    it('keeps a route marked csrf: { exempt: false } protected under an excluded prefix', async () => {
      const hooks = new Router('/hooks')
        .post('/provider', ok)
        .post('/settings')
        .config({ csrf: { exempt: false } })
        .handler(ok)

      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.exclude('/hooks')))
          .mount(hooks),
      )

      expect((await post(app, '/hooks/provider', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/hooks/settings', CROSS_SITE)).status).toBe(403)
    })

    it('takes csrf: { exempt: true } on a router, and csrf: { exempt: false } on one of its routes', async () => {
      const hooks = new Router('/hooks')
        .config({ csrf: { exempt: true } })
        .post('/open', ok)
        .post('/closed')
        .config({ csrf: { exempt: false } })
        .handler(ok)

      const app = await ready(createWebApplication({ adapter: adapter() }).use(csrf()).mount(hooks, echo()))

      expect((await post(app, '/hooks/open', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/hooks/closed', CROSS_SITE)).status).toBe(403)
      expect((await post(app, '/echo', CROSS_SITE)).status).toBe(403)
    })

    // A prefix is a run of whole segments, judged by the path a route was registered under: no spelling of a URL
    // borrows the exemption of a route it did not match.
    it('leaves the registered paths under an excluded prefix alone, and no other', async () => {
      const hooks = new Router('/webhooks').post('/', ok).post('/:id', ok)
      const near = new Router('/webhooksx').post('/', ok)
      const wild = new Router('/catch').post('/*', ok)

      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.exclude('/webhooks', '/catch/webhooks')))
          .mount(hooks, near, wild),
      )

      expect((await post(app, '/webhooks', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/webhooks/123', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/webhooksx', CROSS_SITE)).status).toBe(403)
      // Registered as `/catch/*`, which is not under `/catch/webhooks`.
      expect((await post(app, '/catch/webhooks', CROSS_SITE)).status).toBe(403)
    })
  })

  describe('custom checks', () => {
    /** A cross-site request from `origin`, as a browser sends it. */
    const from = (origin: string): Record<string, string> => ({ ...CROSS_SITE, origin })

    /** Every https subdomain of `example.com`, compared as the docs show: by hostname and scheme. */
    const subdomains: OriginPredicate = (_ctx, { protocol, hostname }) =>
      protocol === 'https:' && hostname.endsWith('.example.com')

    it('lets through what a check trusts, from a browser with or without Fetch Metadata', async () => {
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.trustedOrigins('https://admin.example').trustOrigin(subdomains)))
          .mount(echo()),
      )

      expect((await post(app, '/echo', from('https://app.example.com'))).status).toBe(200)
      expect((await post(app, '/echo', oldBrowser('https://app.example.com'))).status).toBe(200)
      expect((await post(app, '/echo', from('https://admin.example'))).status).toBe(200)
      expect((await post(app, '/echo', from('https://app.example.com.evil.example'))).status).toBe(403)
    })

    // A check only widens: what the rules let through never reaches it, so it has nothing to refuse.
    it('asks nothing about a request the rules let through', async () => {
      const asked: unknown[] = []
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(
            csrf(c =>
              c
                .trustedOrigins('https://admin.example')
                .exclude('/excluded')
                .trustOrigin((_ctx, origin) => asked.push(origin.href) < 0)
                .allowSecFetchSite((_ctx, site) => asked.push(site) < 0),
            ),
          )
          .mount(
            echo(),
            new Router('/hooks').config({ csrf: { exempt: true } }).post('/', ok),
            new Router('/excluded').post('/', ok),
          ),
      )

      expect((await post(app, '/echo', SAME_ORIGIN)).status).toBe(200)
      expect((await app.request('/echo', { headers: CROSS_SITE })).status).toBe(200)
      expect((await post(app, '/hooks', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/excluded', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/echo', from('https://admin.example'))).status).toBe(200)
      expect((await post(app, '/echo', CURL)).status).toBe(200)
      expect((await post(app, '/nothing', CROSS_SITE)).status).toBe(404)
      expect(asked).toEqual([])
    })

    // `null` is what a sandboxed frame sends, and an `http:` page on an HTTPS site is the downgrade: no answer a check
    // gives lets either through.
    it('never lets through Origin: null, a malformed origin or a downgrade, whatever a check answers', async () => {
      const asked: unknown[] = []
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .server(() => ({ trustProxy: true }))
          .use(
            csrf(c =>
              c.trustOrigin((_ctx, origin) => asked.push(origin.href) > 0).allowSecFetchSite(() => asked.push(1) > 0),
            ),
          )
          .mount(echo()),
      )
      const downgrade = { origin: 'http://localhost', 'x-forwarded-proto': 'https' }

      for (const headers of [
        from('null'),
        oldBrowser('null'),
        oldBrowser('evil'),
        from('chrome-extension://abc'),
        { ...CROSS_SITE, ...downgrade },
        downgrade,
      ]) {
        expect((await post(app, '/echo', headers)).status, JSON.stringify(headers)).toBe(403)
      }
      expect(asked).toEqual([])
    })

    it('asks the Sec-Fetch-Site check about same-site and cross-site, and nothing else', async () => {
      const sites: string[] = []
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.allowSecFetchSite((_ctx, site) => sites.push(site) > 0 && site === 'same-site')))
          .mount(echo()),
      )

      expect((await post(app, '/echo', SAME_SITE)).status).toBe(200)
      expect((await post(app, '/echo', CROSS_SITE)).status).toBe(403)
      expect((await post(app, '/echo', { ...SAME_SITE, 'sec-fetch-site': 'Same-Site' })).status).toBe(403)
      // A browser too old to send the header is never asked about, even from the same sibling.
      expect((await post(app, '/echo', oldBrowser('http://blog.localhost'))).status).toBe(403)
      expect(sites).toEqual(['same-site', 'cross-site'])
    })

    // The URL holds the origin and nothing else, so userinfo cannot pose as the host, and each check gets its own.
    it('hands each check a fresh URL of the origin alone, and the request context', async () => {
      const seen: Array<Record<string, string>> = []
      const look: OriginPredicate = (ctx, origin) => {
        seen.push({ href: origin.href, username: origin.username, host: ctx.req.host })
        origin.hostname = 'admin.example'
        return false
      }
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.trustOrigin(look).trustOrigin(look)))
          .mount(echo()),
      )

      expect((await post(app, '/echo', from('https://partner.example@evil.example'))).status).toBe(403)
      expect((await post(app, '/echo', from('HTTPS://Partner.Example:443'))).status).toBe(403)
      expect(seen).toEqual([
        { href: 'https://evil.example/', username: '', host: 'localhost' },
        { href: 'https://evil.example/', username: '', host: 'localhost' },
        { href: 'https://partner.example/', username: '', host: 'localhost' },
        { href: 'https://partner.example/', username: '', host: 'localhost' },
      ])
    })

    // A tenant's front end, looked up by the host it posts to: the context is what tells the tenants apart.
    it('lets a check judge an origin by the request it came with', async () => {
      const frontEnds: Record<string, string> = {
        'a.localhost': 'https://a-app.example',
        'b.localhost': 'https://b-app.example',
      }
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.trustOrigin((ctx, origin) => frontEnds[ctx.req.host] === origin.origin)))
          .mount(echo()),
      )
      const to = (host: string, origin: string) => post(app, '/echo', { ...from(origin), host })

      expect((await to('a.localhost', 'https://a-app.example')).status).toBe(200)
      expect((await to('b.localhost', 'https://b-app.example')).status).toBe(200)
      expect((await to('a.localhost', 'https://b-app.example')).status).toBe(403)
    })

    // A check written in JavaScript can answer anything: only `true` is a yes, so a lookup's record is not one.
    it('reads only true as a yes, sync or async', async () => {
      const answers: Record<string, () => unknown> = {
        true: () => true,
        promise: () => Promise.resolve(true),
        thenable: () => ({ then: (resolve: (value: boolean) => void) => resolve(true) }),
        one: () => 1,
        text: () => 'true',
        record: () => ({ tenant: 'a' }),
        'promise of text': () => Promise.resolve('true'),
      }
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.trustOrigin(ctx => answers[ctx.req.header('x-answer')!]!() as boolean)))
          .mount(echo()),
      )
      const status = async (answer: string) =>
        (await post(app, '/echo', { ...from('https://partner.example'), 'x-answer': answer })).status

      expect(await status('true')).toBe(200)
      expect(await status('promise')).toBe(200)
      expect(await status('thenable')).toBe(200)
      for (const answer of ['one', 'text', 'record', 'promise of text']) {
        expect(await status(answer), answer).toBe(403)
      }
    })

    // A falsy failure read as "continue" would let the forged request run, past every later hook.
    it('fails the request when a check fails, and runs nothing after it', async () => {
      const failures: Record<string, () => unknown> = {
        throws: () => {
          throw new Error('lookup failed')
        },
        'throws nothing': () => {
          throw undefined
        },
        rejects: () => Promise.reject(new Error('lookup failed')),
        'rejects with nothing': () => Promise.reject(),
      }
      let later = 0
      let handled = 0
      const afterwards = () =>
        new (class implements HTTPPlugin {
          register({ server }: HTTPSetupContext): void {
            server.onRequest(() => {
              later++
            })
          }
        })()

      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.trustOrigin(ctx => failures[ctx.req.header('x-failure')!]!() as boolean)))
          .useFn(afterwards)
          .mount(new Router('/echo').post('/', () => (handled++, ok()))),
      )

      for (const failure of Object.keys(failures)) {
        const res = await post(app, '/echo', { ...from('https://partner.example'), 'x-failure': failure })

        expect(res.status, failure).toBe(500)
        expect(await res.json(), failure).toMatchObject({ code: 'ERR_INTERNAL' })
      }
      expect({ later, handled }).toEqual({ later: 0, handled: 0 })
    })

    it('asks origin checks, then site checks, in the order written, and stops at the first yes', async () => {
      const asked: string[] = []
      const answer = (name: string, yes: boolean) => () => asked.push(name) > 0 && yes
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(
            csrf(c =>
              c
                .allowSecFetchSite(answer('site', true))
                .trustOrigin(answer('first', false))
                .trustOrigin(ctx => Promise.resolve(answer('second', ctx.req.header('x-second') === 'yes')()))
                .trustOrigin(answer('third', false)),
            ),
          )
          .mount(echo()),
      )

      expect((await post(app, '/echo', { ...CROSS_SITE, 'x-second': 'yes' })).status).toBe(200)
      expect(asked).toEqual(['first', 'second'])

      asked.length = 0
      expect((await post(app, '/echo', { ...CROSS_SITE, 'x-second': 'no' })).status).toBe(200)
      expect(asked).toEqual(['first', 'second', 'third', 'site'])
    })

    // The second request's answer arrives first: each request still gets its own.
    it('answers concurrent requests each by its own check', async () => {
      const pending = new Map<string, () => void>()
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(
            csrf(c =>
              c.trustOrigin(
                ctx =>
                  new Promise<boolean>(resolve => {
                    const who = ctx.req.header('x-who')!
                    pending.set(who, () => resolve(who === 'partner'))
                  }),
              ),
            ),
          )
          .mount(echo()),
      )

      const partner = post(app, '/echo', { ...from('https://partner.example'), 'x-who': 'partner' })
      const stranger = post(app, '/echo', { ...from('https://partner.example'), 'x-who': 'stranger' })
      await vi.waitFor(() => expect(pending.size).toBe(2))
      pending.get('stranger')!()
      pending.get('partner')!()

      expect((await partner).status).toBe(200)
      expect((await stranger).status).toBe(403)
    })

    it('logs a refusal once, after the last check has declined', async () => {
      const logged: Array<Record<string, unknown>> = []
      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .logger(b => b.use(warnTo(logged)))
          .use(csrf(c => c.trustOrigin(() => false).trustOrigin(async () => false)))
          .mount(echo()),
      )
      const refusals = () => logged.filter(entry => entry.msg === 'Cross-origin request refused').length

      expect((await post(app, '/echo', from('https://partner.example'))).status).toBe(403)
      expect(refusals()).toBe(1)
    })

    // A check widens the plugin it was given to, and no other: a route group's own plugin decides for itself.
    it('does not widen a route group plugin of its own', async () => {
      const admin = new Router('/admin').use(csrf(c => c.name('admin'))).post('/', ok)

      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .use(csrf(c => c.trustOrigin(() => true)))
          .mount(admin, echo()),
      )

      expect((await post(app, '/echo', CROSS_SITE)).status).toBe(200)
      expect((await post(app, '/admin', CROSS_SITE)).status).toBe(403)
    })
  })

  describe('with the rest of the server', () => {
    it('hands a refusal to an enrolled @Catch(ErrCSRFCrossOrigin) handler', async () => {
      @Catch(ErrCSRFCrossOrigin)
      class CrossOriginHandler implements ErrorHandler<ErrCSRFCrossOrigin> {
        handle(ctx: IContext, error: ErrCSRFCrossOrigin): ActionResult {
          return ctx.status(403).body({ caught: error.reason })
        }
      }

      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .errorHandling(e => e.globalHandlers(CrossOriginHandler))
          .use(csrf())
          .mount(echo()),
      )
      const res = await post(app, '/echo', CROSS_SITE)

      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ caught: 'sec-fetch-site' })
    })

    // The query can carry a token a webhook sender was handed, and the check never reads it: the log keeps the path.
    it('logs a refusal with what decided it, and the path without its query', async () => {
      const logged: Array<Record<string, unknown>> = []

      const app = await ready(
        createWebApplication({ adapter: adapter() })
          .logger(b => b.use(warnTo(logged)))
          .use(csrf())
          .mount(echo()),
      )
      await post(app, '/echo?token=s3cret', CROSS_SITE)

      const refusal = logged.find(entry => entry.msg === 'Cross-origin request refused')
      expect(refusal).toMatchObject({
        reason: 'sec-fetch-site',
        method: 'POST',
        path: '/echo',
        origin: 'https://evil.example',
        secFetchSite: 'cross-site',
      })
      expect(JSON.stringify(refusal)).not.toContain('s3cret')
    })

    class HeaderScheme extends BaseAuthenticationHandler<object> {
      constructor() {
        super({})
      }

      async authenticate(ctx: IContext): Promise<AuthenticateResult> {
        const user = ctx.req.header('x-user')
        if (user === undefined) {
          return AuthenticateResult.none()
        }

        const identity = new Identity('Header', true, [new Claim('sub', user, '')])

        return AuthenticateResult.success(new AuthenticationTicket(new Principal(true, [identity]), 'Header'))
      }

      override async challenge(ctx: IContext): Promise<void> {
        ctx.status(401)
      }
    }

    const gated = () =>
      createWebApplication({ adapter: adapter() })
        .install(Authentication(a => a.addStrategy('Header', new HeaderScheme()).default('Header')))
        .install(Authorization(z => z.requireAuthenticatedByDefault()))

    // Hooks run in the order the plugins were written: ahead of the gate, a forged request is refused before anyone
    // is authenticated; behind it, an anonymous one meets the challenge first. Both refuse it.
    it('runs where it was written among the plugins, ahead of or behind the authentication gate', async () => {
      const ahead = await ready(gated().use(csrf()).use(authentication()).mount(echo()))
      expect((await post(ahead, '/echo', CROSS_SITE)).status).toBe(403)
      expect((await post(ahead, '/echo', { ...SAME_ORIGIN, 'x-user': 'alice' })).status).toBe(200)
      await close?.()

      const behind = await ready(gated().use(authentication()).use(csrf()).mount(echo()))
      expect((await post(behind, '/echo', CROSS_SITE)).status).toBe(401)
      expect((await post(behind, '/echo', { ...CROSS_SITE, 'x-user': 'alice' })).status).toBe(403)
    })

    // Written ahead of the gate, a check runs before anyone is authenticated, and `ctx.user` is not set yet.
    it('hands a check the user the gate has established by then', async () => {
      const seen: boolean[] = []
      const check: OriginPredicate = ctx => seen.push((ctx.user as Principal | null)?.authenticated === true) < 0
      const request = { ...CROSS_SITE, 'x-user': 'alice' }

      const ahead = await ready(
        gated()
          .use(csrf(c => c.trustOrigin(check)))
          .use(authentication())
          .mount(echo()),
      )
      await post(ahead, '/echo', request)
      await close?.()

      const behind = await ready(
        gated()
          .use(authentication())
          .use(csrf(c => c.trustOrigin(check)))
          .mount(echo()),
      )
      await post(behind, '/echo', request)

      expect(seen).toEqual([false, true])
    })

    it('covers one route group when registered with router.use(...)', async () => {
      const admin = new Router('/admin').use(csrf(c => c.name('admin'))).post('/', ok)
      const open = new Router('/open').post('/', ok)

      const app = await ready(createWebApplication({ adapter: adapter() }).mount(admin, open))

      expect((await post(app, '/admin', CROSS_SITE)).status).toBe(403)
      expect((await post(app, '/open', CROSS_SITE)).status).toBe(200)
    })

    // A plugin covers the server it was registered on, and only that one.
    it('covers a listener through its own l.use(csrf()), and no other server', async () => {
      const metrics = new Router('/metrics').post('/', ok)
      const api = new Router('/api').post('/', ok)

      const app = (await running(
        createWebApplication({ adapter: adapter() })
          .listener('admin', l =>
            l
              .server(() => ({ listen: listener }))
              .use(csrf())
              .mount(metrics),
          )
          .server(() => ({ listen: listener }))
          .mount(api),
      )) as WebApplication
      const admin = app.listeners.get('admin')!.address!.origin

      expect((await fetch(`${admin}/metrics`, { method: 'POST', headers: CROSS_SITE })).status).toBe(403)
      expect((await fetch(`${admin}/metrics`, { method: 'POST', headers: SAME_ORIGIN })).status).toBe(200)
      expect((await fetch(`${app.address!.origin}/api`, { method: 'POST', headers: CROSS_SITE })).status).toBe(200)
    })
  })
})
