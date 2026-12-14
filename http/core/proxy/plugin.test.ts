import { KiB, MiB } from '@caffeinejs/std/bytes'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import {
  AuthenticateResult,
  Authentication,
  AuthenticationTicket,
  BaseAuthenticationHandler,
  Claim,
  Identity,
  Principal,
  type IContext,
} from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { cors } from '../cors/cors.js'
import { ErrConfiguration } from '../error/common.js'
import { ErrRouteConflict } from '../matcher/matcher.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { authentication } from '../security/security.js'
import { proxy, type ProxyBuilder, type ProxyConfig } from './index.js'
import { startUpstream, type Upstream } from './proxy.testkit.js'
import type { ProxyRequest, ProxyTransport } from './transport.js'

type App = WebApplication<any, any, any, any>

/** An upstream that answers `ok` once it has read the whole request. */
async function upstream(headers: Record<string, string> = {}, status = 200): Promise<Upstream> {
  const up = await startUpstream((req, res) => {
    req.on('end', () => {
      res.writeHead(status, headers)
      res.end('ok')
    })
    req.resume()
  })
  onTestFinished(() => up.close())
  return up
}

/** Bootstraps `app`, and closes it when the test ends. */
async function serve(app: App): Promise<App> {
  onTestFinished(() => app.close().catch(() => undefined))
  await app.bootstrap()
  return app
}

function newApp(): App {
  return createWebApplication({ adapter: adapter() })
}

/** Authenticates any request carrying `x-user`, and answers 401 to the others. */
class HeaderSchemeHandler extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    const user = ctx.req.header('x-user')
    if (user === undefined) {
      return AuthenticateResult.none()
    }

    const principal = new Principal(true, [new Identity('Default', true, [new Claim('sub', user, '')])])
    return AuthenticateResult.success(new AuthenticationTicket(principal, 'Default'))
  }

  override async challenge(ctx: IContext): Promise<void> {
    ctx.status(401)
  }
}

describe('proxy() prefix', () => {
  it.each([
    ['/billing', '/'],
    ['/billing/', '/'],
    ['/billing/x?a=1', '/x?a=1'],
    ['/b%69lling/x', '/x'],
  ])('strips the prefix from %s, which reaches the upstream as %s', async (path, target) => {
    const up = await upstream()
    const app = await serve(newApp().mount(new Router().use(proxy(p => p.prefix('/billing').upstream(up.origin)))))

    const response = await app.request(path)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
    expect(up.requests.map(request => request.target)).toEqual([target])
  })

  it.each(['/billing', '/billing/', '/billing/x?a=1', '/b%69lling/x'])(
    'keeps the prefix of %s with stripPrefix(false)',
    async path => {
      const up = await upstream()
      const app = await serve(
        newApp().mount(new Router().use(proxy(p => p.prefix('/billing').upstream(up.origin).stripPrefix(false)))),
      )

      const response = await app.request(path)

      expect(response.status).toBe(200)
      expect(up.requests.map(request => request.target)).toEqual([path])
    },
  )

  it('strips the path of the router it is nested under as well', async () => {
    const up = await upstream()
    const app = await serve(
      newApp().mount(new Router('/gateway').use(proxy(p => p.prefix('/billing').upstream(up.origin)))),
    )

    expect((await app.request('/gateway/billing/invoices/7')).status).toBe(200)
    expect(up.requests.map(request => request.target)).toEqual(['/invoices/7'])
  })

  it('refuses a prefix that holds a parameter, at start-up', async () => {
    const up = await upstream()
    const app = newApp().mount(new Router().use(proxy(p => p.prefix('/:tenant').upstream(up.origin))))
    onTestFinished(() => app.close().catch(() => undefined))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })
})

describe('a redirect of the upstream', () => {
  /** An upstream that answers every request with a redirect to `location`. */
  const redirecting = (location: string) => upstream({ location }, 302)

  it('leads back under the prefix, and the router it is nested under', async () => {
    const up = await redirecting('/v2/login?next=%2F')
    const app = await serve(
      newApp().mount(new Router('/gateway').use(proxy(p => p.prefix('/billing').upstream(`${up.origin}/v2`)))),
    )

    const response = await app.request('/gateway/billing/invoices', { redirect: 'manual' })

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/gateway/billing/login?next=%2F')
  })

  it('leads back under the base path of the application too', async () => {
    const up = await redirecting('/v2/login')
    const app = await serve(
      newApp()
        .basePath('/app')
        .mount(new Router('/gateway').use(proxy(p => p.prefix('/billing').upstream(`${up.origin}/v2`)))),
    )

    const response = await app.request('/app/gateway/billing/invoices', { redirect: 'manual' })

    expect(response.headers.get('location')).toBe('/app/gateway/billing/login')
  })

  it('loses the base path of the upstream alone with stripPrefix(false)', async () => {
    const up = await redirecting('/v2/gateway/billing/login')
    const app = await serve(
      newApp().mount(
        new Router('/gateway').use(proxy(p => p.prefix('/billing').upstream(`${up.origin}/v2`).stripPrefix(false))),
      ),
    )

    const response = await app.request('/gateway/billing/invoices', { redirect: 'manual' })

    expect(response.headers.get('location')).toBe('/gateway/billing/login')
  })

  it('goes out as sent when it leads outside the upstream base path', async () => {
    const up = await redirecting('https://login.example/start')
    const app = await serve(
      newApp().mount(new Router().use(proxy(p => p.prefix('/billing').upstream(`${up.origin}/v2`)))),
    )

    const response = await app.request('/billing/invoices', { redirect: 'manual' })

    expect(response.headers.get('location')).toBe('https://login.example/start')
  })

  it('leads back under the prefix from a transport that lists its one value', async () => {
    const transport: ProxyTransport = {
      send: async () => ({ status: 302, headers: { location: ['/v2/login'] }, body: null }),
    }
    const app = await serve(
      newApp().mount(
        new Router().use(proxy(p => p.prefix('/billing').upstream('http://b.internal/v2').transport(transport))),
      ),
    )

    const response = await app.request('/billing/invoices', { redirect: 'manual' })

    expect(response.headers.get('location')).toBe('/billing/login')
  })

  it('reaches rewriteResponse as sent when the transport lists two of them', async () => {
    const listed = ['/v2/login', '/v2/other']
    const seen: unknown[] = []
    const app = await serve(
      newApp().mount(
        new Router().use(
          proxy(p =>
            p
              .prefix('/billing')
              .upstream('http://b.internal/v2')
              .transport({ send: async () => ({ status: 302, headers: { location: listed }, body: null }) })
              .rewriteResponse(response => {
                seen.push(response.headers.location)
                return response
              }),
          ),
        ),
      ),
    )

    await app.request('/billing/invoices', { redirect: 'manual' })

    expect(seen).toEqual([['/v2/login', '/v2/other']])
  })

  it('reaches rewriteResponse mapped, and goes out as the hook leaves it', async () => {
    const up = await redirecting('/v2/login')
    const seen: unknown[] = []
    const app = await serve(
      newApp().mount(
        new Router().use(
          proxy(p =>
            p
              .prefix('/billing')
              .upstream(`${up.origin}/v2`)
              .rewriteResponse(response => {
                seen.push(response.headers.location)
                return { ...response, headers: { ...response.headers, location: '/elsewhere' } }
              }),
          ),
        ),
      ),
    )

    const response = await app.request('/billing/invoices', { redirect: 'manual' })

    expect(seen).toEqual(['/billing/login'])
    expect(response.headers.get('location')).toBe('/elsewhere')
  })
})

describe('proxy() access control', () => {
  it('answers an anonymous request 401 under authorize(), and reaches no upstream', async () => {
    const up = await upstream()
    const app = await serve(
      newApp()
        .install(Authentication(auth => auth.addStrategy('Default', new HeaderSchemeHandler()).default('Default')))
        .use(authentication())
        .mount(new Router('/gateway').authorize().use(proxy(p => p.prefix('/billing').upstream(up.origin)))),
    )

    expect((await app.request('/gateway/billing/x')).status).toBe(401)
    expect(up.requests).toEqual([])

    expect((await app.request('/gateway/billing/x', { headers: { 'x-user': 'ada' } })).status).toBe(200)
    expect(up.requests.map(request => request.target)).toEqual(['/x'])
  })
})

describe('proxy() with cors()', () => {
  const routers = (up: Upstream, methods: readonly string[] | undefined) =>
    new Router('/gateway')
      .use(cors(c => c.origins('https://app.example')))
      .use(proxy(p => (methods === undefined ? p : p.methods(...methods)).upstream(up.origin)))

  it('serves a preflight from cors() and forwards the other methods, when OPTIONS is left out', async () => {
    const up = await upstream({ 'access-control-allow-origin': '*' })
    const app = await serve(newApp().mount(routers(up, ['GET', 'POST'])))

    const preflight = await app.request('/gateway/x', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example')
    expect(up.requests).toEqual([])

    const answer = await app.request('/gateway/x', { headers: { origin: 'https://app.example' } })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('access-control-allow-origin')).toBe('https://app.example')
    expect(up.requests.map(request => request.target)).toEqual(['/x'])
  })

  it('fails start-up with ErrRouteConflict when both serve OPTIONS', async () => {
    const up = await upstream()
    const app = newApp().mount(routers(up, undefined))
    onTestFinished(() => app.close().catch(() => undefined))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrRouteConflict)
  })
})

describe('proxy() settings', () => {
  it('lets a setter win over config(...) member by member', async () => {
    const wrong = await upstream()
    const right = await upstream()
    const app = await serve(
      newApp().mount(
        new Router().use(
          proxy(p =>
            p
              .config({ upstream: [wrong.origin], prefix: '/wrong', methods: ['POST'], via: 'configured' })
              .upstream(right.origin)
              .prefix('/billing')
              .methods('GET')
              .via('set'),
          ),
        ),
      ),
    )

    expect((await app.request('/billing/x')).status).toBe(200)
    expect((await app.request('/wrong/x')).status).toBe(404)
    expect((await app.request('/billing/x', { method: 'POST' })).status).toBe(404)
    expect(wrong.requests).toEqual([])
    expect(right.requests.map(request => request.headers.via)).toEqual(['1.1 set'])
  })

  it('reads the settings config(...) holds when no setter names them', async () => {
    const up = await upstream()
    const app = await serve(
      newApp().mount(
        new Router().use(proxy(p => p.config({ upstream: [up.origin], prefix: '/billing', stripPrefix: false }))),
      ),
    )

    expect((await app.request('/billing/x')).status).toBe(200)
    expect(up.requests.map(request => request.target)).toEqual(['/billing/x'])
  })

  it('forwards as its transport, hooks and header settings say', async () => {
    const requests: ProxyRequest[] = []
    const transport: ProxyTransport = {
      send: async request => {
        requests.push(request)
        return { status: 200, headers: {}, body: null }
      },
    }
    const app = await serve(
      newApp().mount(
        new Router().use(
          proxy(p =>
            p
              .upstream('http://a.internal', 'http://b.internal')
              .transport(transport)
              .pick((_ctx, upstreams) => upstreams[1]!)
              .forwarded(false)
              .preserveHost()
              .rewriteRequestHeaders(headers => ({ ...headers, 'x-added': 'yes' }))
              .rewriteResponse(response => ({ ...response, status: 202 })),
          ),
        ),
      ),
    )

    const response = await app.request('/x', { headers: { host: 'client.example', 'x-forwarded-for': '203.0.113.9' } })

    expect(response.status).toBe(202)
    expect(requests.map(request => request.url.href)).toEqual(['http://b.internal/x'])
    expect(requests[0]!.headers).toMatchObject({
      host: 'client.example',
      'x-forwarded-for': '203.0.113.9',
      'x-added': 'yes',
    })
  })

  it('retries as retry(...) says', async () => {
    let sent = 0
    const transport: ProxyTransport = {
      send: async () => ({ status: ++sent === 1 ? 503 : 200, headers: {}, body: null }),
    }
    const app = await serve(
      newApp().mount(
        new Router().use(
          proxy(p => p.upstream('http://a.internal').transport(transport).retry({ maxAttempts: 2, backoff: 0 })),
        ),
      ),
    )

    expect((await app.request('/x')).status).toBe(200)
    expect(sent).toBe(2)
  })

  it.each<[string, (builder: ProxyBuilder) => ProxyBuilder]>([
    ['a timeout of 0', p => p.timeout(0)],
    ['an idleTimeout of 0', p => p.idleTimeout(0)],
    ['a retry that makes no attempt', p => p.retry({ maxAttempts: 0 })],
    ['a prefix that is not text', p => p.prefix(1 as unknown as string)],
    ['a stripPrefix that is not true or false', p => p.stripPrefix('no' as unknown as boolean)],
    ['an empty list of methods', p => p.config({ methods: [] })],
    ['methods that are not a list', p => p.config({ methods: 'GET' as unknown as string[] })],
  ])('fails start-up with ErrConfiguration for %s', async (_name, set) => {
    const app = newApp().mount(new Router().use(proxy(p => set(p.upstream('http://a.internal')))))
    onTestFinished(() => app.close().catch(() => undefined))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('answers 404 to a method methods(...) leaves out', async () => {
    const up = await upstream()
    const app = await serve(
      newApp().mount(new Router().use(proxy(p => p.prefix('/billing').upstream(up.origin).methods('GET')))),
    )

    expect((await app.request('/billing/x', { method: 'POST', body: 'a' })).status).toBe(404)
    expect(up.requests).toEqual([])
    expect((await app.request('/billing/x')).status).toBe(200)
    expect(up.requests.map(request => request.method)).toEqual(['GET'])
  })

  it('fails start-up with ErrConfiguration for a key config(...) does not know', async () => {
    const up = await upstream()
    const unknown = { upstream: [up.origin], retries: 2 } as ProxyConfig
    const app = newApp().mount(new Router().use(proxy(p => p.config(unknown))))
    onTestFinished(() => app.close().catch(() => undefined))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('fails start-up with ErrConfiguration for a method that is not a method name', async () => {
    const up = await upstream()
    const app = newApp().mount(new Router().use(proxy(p => p.upstream(up.origin).methods('GET POST'))))
    onTestFinished(() => app.close().catch(() => undefined))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('fails start-up with ErrConfiguration for a bodyLimit that is not a size', async () => {
    const up = await upstream()
    const app = newApp().mount(new Router().use(proxy(p => p.upstream(up.origin).bodyLimit(0))))
    onTestFinished(() => app.close().catch(() => undefined))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })
})

describe('proxy() body limit', () => {
  const body = 'x'.repeat(1 * MiB + 1)

  it('answers 413 to an upload over the server limit, and reaches no upstream', async () => {
    const up = await upstream()
    const app = await serve(newApp().mount(new Router().use(proxy(p => p.upstream(up.origin)))))

    const response = await app.request('/x', { method: 'POST', body })

    expect(response.status).toBe(413)
    expect(up.requests).toEqual([])
  })

  it('answers 413 to an upload over the limit bodyLimit(...) sets', async () => {
    const up = await upstream()
    const app = await serve(newApp().mount(new Router().use(proxy(p => p.upstream(up.origin).bodyLimit(1 * KiB)))))

    const response = await app.request('/x', { method: 'POST', body: 'x'.repeat(2 * KiB) })

    expect(response.status).toBe(413)
    expect(up.requests).toEqual([])
  })

  it('delivers an upload whole when bodyLimit(...) raises the limit over it', async () => {
    const up = await upstream()
    const app = await serve(newApp().mount(new Router().use(proxy(p => p.upstream(up.origin).bodyLimit(2 * MiB)))))

    const response = await app.request('/x', { method: 'POST', body })

    expect(response.status).toBe(200)
    expect(up.requests).toHaveLength(1)
    expect(up.requests[0]!.body.equals(Buffer.from(body))).toBe(true)
  })
})

describe('proxy() close', () => {
  it('ends the connections of the transport it created when the application closes', async () => {
    let closed!: () => void
    const connectionClosed = new Promise<void>(resolve => (closed = resolve))
    const up = await startUpstream((req, res) => {
      req.socket.once('close', closed)
      req.on('end', () => res.end('ok'))
      req.resume()
    })
    onTestFinished(() => up.close())
    const app = await serve(newApp().mount(new Router().use(proxy(p => p.upstream(up.origin)))))

    expect(await (await app.request('/x')).text()).toBe('ok')
    await app.close()

    await connectionClosed
  })

  it('leaves a transport it was given open', async () => {
    const close = vi.fn(async () => undefined)
    const transport: ProxyTransport = {
      send: async () => ({ status: 200, headers: { 'content-length': '0' }, body: null }),
      close,
    }
    const app = await serve(
      newApp().mount(new Router().use(proxy(p => p.upstream('http://localhost:1').transport(transport)))),
    )

    expect((await app.request('/x')).status).toBe(200)
    await app.close()

    expect(close).not.toHaveBeenCalled()
  })
})
