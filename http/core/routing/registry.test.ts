import { KiB } from '@caffeinejs/std/bytes'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Router, RouteRegistry, version, type Route, type ServerRoutes, type WebApplication } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'

/**
 * A reader of the registry sees every server's routes or none: a plugin that read it while servers were still being
 * built would report the application's routes as the few registered so far.
 */
describe('RouteRegistry', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close().catch(() => undefined)
    app = undefined
  })

  it('refuses a read while servers are still being built', async () => {
    app = createWebApplication({ adapter: adapter() }).use(context => {
      void context.container.get(RouteRegistry).servers
    }) as WebApplication

    await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_APPLICATION_NOT_READY' })
  })

  it("refuses a read from a listener's plugin, the application's own server being built already", async () => {
    app = createWebApplication({ adapter: adapter() })
      .mount(new Router('/api').get('/', () => 'api'))
      .listener('admin', l =>
        l.use(context => {
          void context.container.get(RouteRegistry).servers
        }),
      ) as WebApplication

    await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_APPLICATION_NOT_READY' })
  })

  it('refuses a read after a bootstrap that failed at a later server', async () => {
    const failure = new Error('unreachable')
    let registry: RouteRegistry | undefined
    app = createWebApplication({ adapter: adapter() })
      .mount(new Router('/api').get('/', () => 'api'))
      .listener('admin', l =>
        l.use(context => {
          registry = context.container.get(RouteRegistry)
          throw failure
        }),
      ) as WebApplication

    await expect(app.bootstrap()).rejects.toBe(failure)

    expect(() => registry!.servers).toThrow(expect.objectContaining({ code: 'ERR_APPLICATION_NOT_READY' }))
  })

  it('answers once the application has bootstrapped', async () => {
    app = createWebApplication({ adapter: adapter() }) as WebApplication

    await app.bootstrap()

    expect(app.container.get(RouteRegistry).servers.map(server => server.server)).toEqual([undefined])
  })
})

describe('a registry entry', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close().catch(() => undefined)
    app = undefined
  })

  it('lists a GET route once, with the HEAD the server adds for it', async () => {
    app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/pets').get('/').handler(() => []),
    ) as WebApplication
    await app.bootstrap()

    const { routes } = app.container.get(RouteRegistry).servers[0]

    expect(routes).toHaveLength(1)
    expect(routes[0].methods).toEqual(['GET', 'HEAD'])
    expect(routes[0].url).toBe('/pets')
  })

  it('holds the body limit an onRoute hook wrote', async () => {
    app = createWebApplication({ adapter: adapter() })
      .use(({ server }) => {
        server.onRoute(route => {
          route.bodyLimit = 1 * KiB
        })
      })
      .mount(new Router('/pets').get('/').handler(() => [])) as WebApplication
    await app.bootstrap()

    const { routes } = app.container.get(RouteRegistry).servers[0]

    expect(routes[0].bodyLimit).toBe(1 * KiB)
  })

  it('leaves HEAD out of a GET route whose HEAD another route answers, whichever was declared first', async () => {
    app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/a')
        .get('/')
        .handler(() => [])
        .head('/')
        .handler(() => undefined),
      new Router('/b')
        .head('/')
        .handler(() => undefined)
        .get('/')
        .handler(() => []),
    ) as WebApplication
    await app.bootstrap()

    const { routes } = app.container.get(RouteRegistry).servers[0]

    expect(routes.map(entry => [entry.url, entry.methods])).toEqual([
      ['/a', ['GET']],
      ['/a', ['HEAD']],
      ['/b', ['HEAD']],
      ['/b', ['GET']],
    ])
  })

  it('lists HEAD on each of two GET routes at one path that a constraint tells apart', async () => {
    app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/v')
        .get('/')
        .name('v1')
        .config(version('1.0.0'))
        .handler(() => 1)
        .get('/')
        .name('v2')
        .config(version('2.0.0'))
        .handler(() => 2),
    ) as WebApplication
    await app.bootstrap()

    const { routes } = app.container.get(RouteRegistry).servers[0]

    expect(routes.map(entry => entry.methods)).toEqual([
      ['GET', 'HEAD'],
      ['GET', 'HEAD'],
    ])
  })

  it("gives a route's path with its router's prefix and without the server's base path", async () => {
    app = createWebApplication({ adapter: adapter() })
      .basePath('/base')
      .mount(new Router('/pets').get('/:id', () => 'x'))
      .listener('admin', l => l.mount(new Router('/jobs').get('/', () => 'x'))) as WebApplication
    await app.bootstrap()

    const { servers } = app.container.get(RouteRegistry)

    expect(servers.map(entry => [entry.basePath, entry.routes.map(route => route.url)])).toEqual([
      ['/base', ['/pets/:id']],
      ['', ['/jobs']],
    ])
  })

  it('holds the group, options and declared fields a request to it sees', async () => {
    let served: Route | undefined
    app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/pets').get('/').handler(ctx => {
        served = ctx.route
        return []
      }),
    ) as WebApplication
    await app.bootstrap()

    await app.request('/pets')
    const [entry] = app.container.get(RouteRegistry).servers[0].routes

    expect(served).not.toBe(undefined)
    expect(entry.group).toBe(served!.group)
    expect(entry.options).toBe(served!.options)
    expect(entry.authorization).toBe(served!.authorization)
    expect(entry.name).toEqual(served!.name)
  })

  it('gives every route of one group the same group, and another group its own', async () => {
    app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/pets')
        .get('/')
        .handler(() => [])
        .post('/')
        .handler(() => 'id'),
      new Router('/jobs').get('/').handler(() => []),
    ) as WebApplication
    await app.bootstrap()

    const { routes } = app.container.get(RouteRegistry).servers[0]

    expect(routes[0].group).toBe(routes[1].group)
    expect(routes[2].group).not.toBe(routes[0].group)
  })

  it("hands no reader the engine's own parts of a route or its group", async () => {
    let defined: object | undefined
    let served: object | undefined
    app = createWebApplication({ adapter: adapter() })
      .use(({ server }) => {
        server.onRoute(route => {
          defined = route
        })
      })
      .mount(
        new Router('/pets').get('/').handler(ctx => {
          served = ctx.route
          return []
        }),
      ) as WebApplication
    await app.bootstrap()

    await app.request('/pets')
    const [entry] = app.container.get(RouteRegistry).servers[0].routes
    const engineRoute = ['route', 'path', 'method', 'dispatch', 'hooks', 'catchBy', 'hasHeader']
    const engineGroup = ['prefix', 'routes', 'onRequest', 'handleError', 'catchBy', 'scopes']

    for (const route of [entry, defined as Route, served as Route]) {
      expect(engineRoute.filter(key => key in route)).toEqual([])
      expect(engineGroup.filter(key => key in route.group)).toEqual([])
    }
  })
})

// A tool reading the registry (the devtools routes page) must see a listener's routes under that listener.
describe('route registry across listeners', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  function servers(): readonly ServerRoutes[] {
    return app!.container.get(RouteRegistry).servers
  }

  function route(server: string | undefined, url: string): Route | undefined {
    return servers()
      .find(entry => entry.server === server)
      ?.routes.find(record => record.url === url)
  }

  it("lists the application's own server first, then each listener with the routes mounted on it alone", async () => {
    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l => l.mount(new Router('/jobs').get('/', () => 'jobs')))
      .mount(new Router('/api').get('/', () => 'api')) as WebApplication

    await app.bootstrap()

    expect(servers().map(entry => [entry.server, entry.routes.map(record => record.url)])).toEqual([
      [undefined, ['/api']],
      ['admin', ['/jobs']],
    ])
  })

  it('lists listeners in install order, not by name', async () => {
    app = createWebApplication({ adapter: adapter() })
      .listener('zulu', l => l.mount(new Router('/z').get('/', () => 'z')))
      .listener('alpha', l => l.mount(new Router('/a').get('/', () => 'a'))) as WebApplication

    await app.bootstrap()

    expect(servers().map(entry => entry.server)).toEqual([undefined, 'zulu', 'alpha'])
  })

  it('lists the routes a plugin mounted on a listener under that listener', async () => {
    app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
      l.use(context => {
        context.server.mount(new Router('/metrics').get('/', () => 'up'))
      }),
    ) as WebApplication

    await app.bootstrap()

    expect(route('admin', '/metrics')?.url).toBe('/metrics')
    expect(route(undefined, '/metrics')).toBe(undefined)
  })
})
