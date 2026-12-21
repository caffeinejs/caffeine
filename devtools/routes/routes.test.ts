import { $t } from '@caffeinejs/application/schema'
import { brewer } from '@caffeinejs/brewer'
import {
  AuthenticateResult,
  Authentication,
  authentication,
  AuthenticationTicket,
  Authorization,
  BaseAuthenticationHandler,
  csrf,
  type Guard,
  healthProbes,
  type IContext,
  Identity,
  Principal,
  Router,
  createWebApplication,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { MiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { DevTools, type DevToolsRoutes } from '../devtools.js'

/** Authenticates whoever sends `x-user`. */
class HeaderScheme extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    return ctx.req.header('x-user') === undefined
      ? AuthenticateResult.none()
      : AuthenticateResult.success(
          new AuthenticationTicket(new Principal(true, [new Identity('Header', true, [])]), 'Header'),
        )
  }
}

class KeeperGuard implements Guard {
  guard(): boolean {
    return true
  }
}

/**
 * The routes page answers "what can anyone reach, and what does each route require" for every server, the
 * devtools' own included, served from a server of its own: a route missing from it is one nobody reviews.
 */
describe('routesRouter', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  const loopback = { host: '127.0.0.1', port: 0 }

  /** The devtools of an application with two servers besides theirs, read as `user` when one is named. */
  async function boot(user?: string) {
    app = createWebApplication({ adapter: node(), logger: false })
      .server(() => ({ listen: loopback }))
      .install(Authentication(a => a.addStrategy('Header', new HeaderScheme())))
      .install(Authorization(z => z.requireAuthenticatedByDefault()))
      .listener('admin', l =>
        l
          .server(() => ({ listen: loopback }))
          .use(authentication())
          .mount(new Router('/jobs').get('/', () => [])),
      )
      .install(DevTools(d => d.port(0)))
      .use(authentication())
      .use(healthProbes(h => h.enabled(true)))
      .use(({ server }) => {
        server.onRoute(route => {
          if (route.url === '/hooks') {
            route.options.csrf = { exempt: true }
          }
        })
      })
      .mount(
        new Router('/pets').authorize({ roles: ['keeper'] }).get('/', () => []),
        new Router('/reports')
          .authorize({ schemes: ['Header'] })
          .guards([KeeperGuard])
          .post('/')
          .schema({ body: $t.Object({ name: $t.String() }) })
          .produces('text/csv')
          .status(201)
          .timeout(5 * Second)
          .bodyLimit(1 * MiB)
          .handler(() => 'id'),
        new Router('/hooks').post('/').handler(() => 'ok'),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    app.container.bind(KeeperGuard, t => t.toSelf())
    await app.run()

    // The fallback policy reaches the devtools too: their own server runs the gate.
    return brewer<DevToolsRoutes>(`${app.listeners.get('devtools')!.address!.origin}/devtools`, {
      headers: user === undefined ? {} : { 'x-user': user },
    })
  }

  async function servers(devtools: Awaited<ReturnType<typeof boot>>, server?: string) {
    const res = await devtools.routes.get({ query: server === undefined ? {} : { server } })

    expect(res.status).toBe(200)
    return res.status === 200 ? res.json() : []
  }

  it("lists every server's routes, the devtools' own and a probe's included", async () => {
    const devtools = await boot('ops')

    const listed = await servers(devtools)

    expect(listed.map(server => server.server)).toEqual(['', 'admin', 'devtools'])
    expect(listed[0]!.routes.map(route => route.url)).toEqual(expect.arrayContaining(['/pets', '/livez']))
    expect(listed[1]!.routes.map(route => route.url)).toEqual(['/jobs'])
    expect(listed[2]!.routes.map(route => route.url)).toContain('/devtools/routes')
    expect(listed[0]!.routes.find(route => route.url === '/pets')!.security.authorization.roleGroups).toEqual([
      ['keeper'],
    ])
  })

  it('answers one server when asked, the application’s own by its empty name', async () => {
    const devtools = await boot('ops')

    expect((await servers(devtools, 'admin')).map(server => server.server)).toEqual(['admin'])
    expect((await servers(devtools, '')).map(server => server.server)).toEqual([''])
  })

  it("puts the devtools under the application's fallback policy", async () => {
    const devtools = await boot()

    expect((await devtools.routes.get()).status).toBe(401)
  })

  /** The devtools' entry for a URL of the application `boot` starts, on its own server unless one is named. */
  async function bootEntries() {
    const listed = await servers(await boot('ops'))

    return (url: string, server = '') =>
      listed.find(entry => entry.server === server)!.routes.find(route => route.url === url)!
  }

  it('describes a route by what it declares', async () => {
    const at = await bootEntries()

    expect(at('/reports')).toEqual({
      methods: ['POST'],
      url: '/reports',
      handler: 'post_index',
      group: 'Reports',
      produces: 'text/csv',
      consumes: [],
      status: 201,
      timeout: 5 * Second,
      bodyLimit: 1 * MiB,
      schema: { params: false, querystring: false, headers: false, body: true, response: false },
      security: {
        authentication: { skipped: false, schemes: ['Header'], allowAnonymous: false },
        // Naming schemes alone asks for the default policy.
        authorization: { protected: true, fallback: false, policies: [], roleGroups: [], defaultPolicy: true },
        guards: ['KeeperGuard'],
      },
    })
  })

  it('names no scheme for a route that declares none, though the application has a default', async () => {
    const at = await bootEntries()

    expect(at('/pets').security.authentication.schemes).toEqual([])
  })

  it('says a route is exempt from the cross-origin check or answers safe methods alone, and nothing otherwise', async () => {
    const at = await bootEntries()

    expect(at('/hooks').security.csrf).toBe('exempt')
    expect(at('/pets').security.csrf).toBe('safe')
    expect(at('/reports').security.csrf).toBe(undefined)
  })

  /** The devtools' entry for a method and URL of the application that mounts `routers`. */
  async function entriesOf(...routers: Router<any, any, any, any, any>[]) {
    app = createWebApplication({ adapter: node(), logger: false })
      .server(() => ({ listen: loopback }))
      .install(
        Authentication(a =>
          a.addStrategy('Header', new HeaderScheme()).addStrategy('Other', new HeaderScheme()).default('Header'),
        ),
      )
      .install(
        Authorization(z => z.requireAuthenticatedByDefault().addPolicy('SignedIn', p => p.requireAuthenticated())),
      )
      .install(DevTools(d => d.port(0)))
      .use(authentication())
      .use(csrf(c => c.exclude('/excluded')))
      .mount(...routers) as unknown as WebApplication<never, never, unknown, NodeAdapter>
    await app.run()
    const devtools = brewer<DevToolsRoutes>(`${app.listeners.get('devtools')!.address!.origin}/devtools`, {
      headers: { 'x-user': 'ops' },
    })
    const [own] = await servers(devtools, '')

    return (method: string, url: string) =>
      own!.routes.find(route => route.url === url && route.methods.includes(method))!
  }

  it('reads the cross-origin mark a router or a route declares, and reports no exclusion or protection', async () => {
    const at = await entriesOf(
      new Router('/marked')
        .config({ csrf: { exempt: true } })
        .post('/a', () => 'x')
        .get('/b', () => 'x')
        .post('/kept')
        .config({ csrf: { exempt: false } })
        .handler(() => 'x'),
      new Router('/excluded').post('/a', () => 'x'),
      new Router('/plain').route(['GET', 'POST'], '/both', () => 'x'),
    )

    expect(at('POST', '/marked/a').security.csrf).toBe('exempt')
    expect(at('GET', '/marked/b').security.csrf).toBe('exempt')
    expect(at('POST', '/marked/kept').security.csrf).toBe(undefined)
    expect(at('POST', '/excluded/a').security.csrf).toBe(undefined)
    expect(at('GET', '/plain/both').security.csrf).toBe(undefined)
    expect(at('GET', '/plain/both').methods).toEqual(['GET', 'POST', 'HEAD'])
  })

  it('names what a route consumes, the policy it asks for, and each part a schema describes', async () => {
    const text = $t.Object({ id: $t.String() })
    const at = await entriesOf(
      new Router('/described')
        .authorize({ policy: 'SignedIn' })
        .post('/params/:id')
        .schema({ params: text })
        .consumes('application/json')
        .handler(() => 'x')
        .post('/querystring')
        .schema({ querystring: text })
        .handler(() => 'x')
        .post('/headers')
        .schema({ headers: text })
        .handler(() => 'x')
        .post('/response')
        .schema({ response: { 200: text } })
        .handler(() => ({ id: 'x' })),
    )
    const params = at('POST', '/described/params/:id')
    const none = { params: false, querystring: false, headers: false, body: false, response: false }

    expect(params.consumes).toEqual(['application/json'])
    expect(params.security.authorization.policies).toEqual(['SignedIn'])
    expect(params.schema).toEqual({ ...none, params: true })
    expect(at('POST', '/described/querystring').schema).toEqual({ ...none, querystring: true })
    expect(at('POST', '/described/headers').schema).toEqual({ ...none, headers: true })
    expect(at('POST', '/described/response').schema).toEqual({ ...none, response: true })
  })

  it("names a route's own schemes, or its group's when it names none, and adds its roles to the group's", async () => {
    const at = await entriesOf(
      new Router('/grouped')
        .authorize({ schemes: ['Other'], roles: ['a', 'b'] })
        .get('/inherits', () => 'x')
        .get('/own')
        .authorize({ schemes: ['Header'], roles: ['c'] })
        .handler(() => 'x'),
    )
    const inherits = at('GET', '/grouped/inherits')
    const own = at('GET', '/grouped/own')

    expect(inherits.methods).toEqual(['GET', 'HEAD'])
    expect(inherits.security.authentication.schemes).toEqual(['Other'])
    expect(inherits.security.authorization.roleGroups).toEqual([['a', 'b']])
    expect(own.security.authentication.schemes).toEqual(['Header'])
    expect(own.security.authorization.roleGroups).toEqual([['a', 'b'], ['c']])
  })

  it('reports a route declared public as open, under a fallback policy that would protect it', async () => {
    const at = await entriesOf(
      new Router('/public')
        .authorize({ allowAnonymous: true })
        .get('/')
        .handler(() => 'x'),
    )
    const { authentication, authorization } = at('GET', '/public').security

    expect(authentication.allowAnonymous).toBe(true)
    expect(authorization.protected).toBe(false)
    expect(authorization.fallback).toBe(false)
  })

  it('reports a health probe as outside access control', async () => {
    const at = await bootEntries()
    const { authentication, authorization } = at('/livez').security

    expect(authentication.skipped).toBe(true)
    expect(authorization.protected).toBe(false)
  })

  it('reports a route the fallback policy protects', async () => {
    const at = await bootEntries()
    const { authorization } = at('/jobs', 'admin').security

    expect(authorization.protected).toBe(true)
    expect(authorization.fallback).toBe(true)
    expect(at('/pets').security.authorization.fallback).toBe(false)
  })

  it('names the schemes and the fallback policy', async () => {
    const devtools = await boot('ops')

    const res = await devtools.routes.security.get()
    const security = await res.json()

    expect(res.status).toBe(200)
    expect(security.authentication).toEqual({ schemes: ['Header'], defaultScheme: 'Header' })
    expect(security.authorization).toMatchObject({ fallbackPolicy: expect.any(String) })
    expect(security.authorization).not.toHaveProperty('fallbackExcept')
    expect(security).not.toHaveProperty('gates')
  })
})
