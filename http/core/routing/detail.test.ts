import { newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { type InferSchema, $t } from '@caffeinejs/application/schema'
import { CaffeineIoC } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../../application.js'
import { configureRouteGroup } from '../../decorators/registrar/registrar.js'
import { Controller, Get, Use } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { Keys } from '../../symbols.js'
import { ErrConfiguration } from '../error/common.js'
import type { RouteDetail, RouteGroupDetail } from './detail.js'
import { type AnyRouter, Router } from './programmatic/programmatic.js'

// A field an application added, holding a list.
declare module './detail.js' {
  interface RouteDetail {
    testOwners?: readonly string[]
  }
  interface RouteGroupDetail {
    testOwners?: readonly string[]
  }
}

let app: { close(): Promise<void> } | undefined

afterEach(async () => {
  await app?.close().catch(() => undefined)
  app = undefined
})

/** The detail of the group at `path` and of its first route, as a reader of the application's routes finds them. */
async function detailAt(path: string, ...routers: AnyRouter[]) {
  const built = createWebApplication({ adapter: adapter() }).mount(...routers)
  app = built
  await built.bootstrap()

  const group = built.routeGroups.find(candidate => candidate.path === path)!
  return { group: group.detail, route: group.routes[0]!.detail }
}

function failureOf(...routers: AnyRouter[]): Promise<unknown> {
  const built = createWebApplication({ adapter: adapter() }).mount(...routers)
  app = built

  return built.bootstrap().then(
    () => undefined,
    (err: unknown) => err,
  )
}

describe('route detail', () => {
  it('lays a later detail over an earlier one, field by field', async () => {
    const { group, route } = await detailAt(
      '/r',
      new Router('/r')
        .detail({ name: 'First', description: 'Kept' })
        .detail({ name: 'Second', description: undefined })
        .get('/')
        .detail({ summary: 'Kept', tags: ['a', 'b'] })
        .detail({ summary: undefined, tags: ['c'] })
        .handler(() => null),
    )

    expect(group).toEqual({ name: 'Second', description: 'Kept' })
    expect(route).toEqual({ summary: 'Kept', tags: ['c'] })
  })

  it('has none on a router and a route that declare none', async () => {
    const { group, route } = await detailAt(
      '/r',
      new Router('/r').config({ cors: false }).get('/', () => null),
    )

    expect(group).toBe(undefined)
    expect(route).toBe(undefined)
  })

  // A reader that wants both levels reads each: a route is not described by what describes its router.
  it('keeps a router’s detail off its routes, and passes it to a nested router field by field', async () => {
    const router = new Router('/r')
      .detail({ name: 'Outer', internal: true })
      .get('/', () => null)
      .group('/nested', nested => nested.detail({ name: 'Inner' }).get('/', () => null))

    expect(await detailAt('/r', router)).toEqual({ group: { name: 'Outer', internal: true }, route: undefined })
    await app?.close()
    expect(await detailAt('/r/nested', router)).toEqual({ group: { name: 'Inner', internal: true }, route: undefined })
  })

  it('hands a function the application configuration and what was written before it', async () => {
    const schema = $t.Object({ store: $t.String() })
    type AppConfig = InferSchema<typeof schema>
    const config = newConfiguration(schema)
      .source(new InlineConfigSource({ store: 'Rex & co' }))
      .build().config

    const built = createWebApplication({ adapter: adapter(), container: new CaffeineIoC(), config }).mount(
      new Router('/r')
        .configType<AppConfig>()
        .detail({ name: 'Orders' })
        .detail((detail, { config }) => {
          detail.description = `${detail.name} of ${config.store}`
        })
        .get('/')
        .detail({ summary: 'List', deprecated: true })
        .detail((detail, { config }) => {
          detail.summary = `${detail.summary} ${config.store}`
          detail.deprecated = undefined
        })
        .detail({ operationId: 'list' })
        .handler(() => null),
    )
    app = built
    await built.bootstrap()

    const group = built.routeGroups.find(candidate => candidate.path === '/r')!
    expect(group.detail).toEqual({ name: 'Orders', description: 'Orders of Rex & co' })
    expect(group.routes[0]!.detail).toEqual({ summary: 'List Rex & co', deprecated: undefined, operationId: 'list' })
  })

  it('hands a function its own level alone, not the levels around it', async () => {
    const seen: unknown[] = []
    const record = (detail: RouteDetail | RouteGroupDetail) => void seen.push({ ...detail })

    await detailAt(
      '/outer/inner',
      new Router('/outer').detail({ description: 'outer' }).mount(
        new Router('/inner')
          .detail({ name: 'Inner' })
          .detail(record)
          .get('/')
          .detail(record)
          .handler(() => null),
      ),
    )

    expect(seen).toEqual([{ name: 'Inner' }, {}])
  })

  it('runs a router’s function once, whatever is nested under it by the router or by its plugins', async () => {
    const configure = vi.fn((detail: RouteGroupDetail) => {
      detail.description = 'outer'
    })
    const plugged = new Router('/plugged').get('/', () => null)

    const { group } = await detailAt(
      '/outer/a',
      new Router('/outer')
        .detail(configure)
        .use(({ server }) => {
          server.mount(plugged)
        })
        .get('/', () => null)
        .mount(
          new Router('/a').get('/', () => null),
          new Router('/b').get('/', () => null),
        ),
    )

    expect(group).toEqual({ description: 'outer' })
    expect(configure).toHaveBeenCalledTimes(1)
  })

  it('refuses to start when a function throws, with what it threw as the cause', async () => {
    const thrown = new Error('no store')
    const fail = () => {
      throw thrown
    }

    for (const router of [
      new Router('/r').detail(fail).get('/', () => null),
      new Router('/r')
        .get('/')
        .detail(fail)
        .handler(() => null),
    ]) {
      const failure = await failureOf(router)

      expect(failure).toBeInstanceOf(ErrConfiguration)
      expect((failure as Error).cause).toBe(thrown)
    }
  })

  // The router's own name is what the reader can search for: the group that compiles first may be one nested in it.
  it('names the router that holds the throwing function, not one nested under it', async () => {
    const failure = await failureOf(
      new Router('/outer')
        .name('outer-router')
        .detail(() => {
          throw new Error('no store')
        })
        .mount(new Router('/inner').name('inner-router').get('/', () => null)),
    )

    expect((failure as Error).message).toContain('"outer-router"')
    expect((failure as Error).message).not.toContain('"inner-router"')
  })

  // Nothing would wait on it: a field it writes later would never be read. The type refuses it too; this is a caller
  // the type does not reach.
  it('refuses to start when a function returns a promise', async () => {
    const failure = await failureOf(new Router('/r').detail((async () => undefined) as never).get('/', () => null))

    expect(failure).toBeInstanceOf(ErrConfiguration)
  })

  it('leaves what was authored unchanged when an onRoute hook writes to a route’s detail', async () => {
    const router = new Router('/r')
      .get('/')
      .detail({ summary: 'Authored' })
      .handler(() => null)
    const seen: unknown[] = []

    for (let i = 0; i < 2; i++) {
      const built = createWebApplication({ adapter: adapter() })
        .use(({ server }) => {
          server.onRoute(route => {
            seen.push(route.detail?.summary)
            route.detail!.summary = 'Enriched'
          })
        })
        .mount(router)
      await built.bootstrap()
      await built.close()
    }

    expect(seen).toEqual(['Authored', 'Authored'])
  })

  // An object read from configuration may carry an own `__proto__`: it must not become the detail's prototype.
  it('skips a plain object’s own __proto__ key', async () => {
    const { route } = await detailAt(
      '/r',
      new Router('/r')
        .get('/')
        .detail(JSON.parse('{"summary":"a","__proto__":{"internal":true}}') as RouteDetail)
        .handler(() => null),
    )

    expect(route).toEqual({ summary: 'a' })
    expect(route?.internal).toBe(undefined)
  })

  it('replaces a list and an object field, on one level and from a router to one nested in it', async () => {
    const router = new Router('/r')
      .detail({ testOwners: ['a'], externalDocs: { url: 'https://a.example', description: 'A' } })
      .get('/')
      .detail({ testOwners: ['a'] })
      .detail({ testOwners: ['b'] })
      .handler(() => null)
      .group('/nested', nested =>
        nested.detail({ testOwners: ['b'], externalDocs: { url: 'https://b.example' } }).get('/', () => null),
      )

    expect((await detailAt('/r', router)).route).toEqual({ testOwners: ['b'] })
    await app?.close()
    expect((await detailAt('/r/nested', router)).group).toEqual({
      testOwners: ['b'],
      externalDocs: { url: 'https://b.example' },
    })
  })

  it('runs a route’s function once, whatever its router’s plugins mount', async () => {
    const configure = vi.fn()

    await detailAt(
      '/outer',
      new Router('/outer')
        .use(({ server }) => {
          server.mount(new Router('/plugged').get('/', () => null))
        })
        .get('/')
        .detail(configure)
        .handler(() => null),
    )

    expect(configure).toHaveBeenCalledTimes(1)
  })

  it('runs a router’s function once for each place it is mounted at, each with a detail of its own', async () => {
    let runs = 0
    const shared = new Router('/shared')
      .detail(detail => {
        detail.description = `run ${++runs}`
      })
      .get('/', () => null)
    const built = createWebApplication({ adapter: adapter() }).mount(
      new Router('/a').mount(shared),
      new Router('/b').mount(shared),
    )
    app = built
    await built.bootstrap()

    expect(built.routeGroups.map(group => [group.path, group.detail])).toEqual([
      ['/a/shared', { description: 'run 1' }],
      ['/b/shared', { description: 'run 2' }],
    ])
  })

  it('runs a route’s function once for each place its router is mounted at, each with a detail of its own', async () => {
    let runs = 0
    const shared = new Router('/shared')
      .get('/')
      .detail(detail => {
        detail.summary = `run ${++runs}`
      })
      .handler(() => null)
    const built = createWebApplication({ adapter: adapter() }).mount(
      new Router('/a').mount(shared),
      new Router('/b').mount(shared),
    )
    app = built
    await built.bootstrap()

    expect(built.routeGroups.map(group => group.routes[0]!.detail)).toEqual([
      { summary: 'run 1' },
      { summary: 'run 2' },
    ])
  })

  it('gives a router an onRoute hook mounts the detail of the router it lands under, without running it again', async () => {
    const configure = vi.fn((detail: RouteGroupDetail) => {
      detail.description = 'outer'
    })
    const seen: unknown[] = []
    const built = createWebApplication({ adapter: adapter() })
      .use(({ server }) => {
        server.onRoute((route, kit) => {
          seen.push([route.url, route.group.detail])
          if (route.url === '/outer') {
            kit.server.mount(new Router('/late').detail({ name: 'Late' }).get('/', () => null))
          }
        })
      })
      .mount(new Router('/outer').detail(configure).get('/', () => null))
    app = built
    await built.bootstrap()

    expect(seen).toEqual(
      expect.arrayContaining([
        ['/outer', { description: 'outer' }],
        ['/outer/late', { description: 'outer', name: 'Late' }],
      ]),
    )
    expect(configure).toHaveBeenCalledTimes(1)
  })

  it('names the route whose function throws', async () => {
    const failure = await failureOf(
      new Router('/r')
        .name('orders')
        .get('/')
        .name('list')
        .detail(() => {
          throw new Error('no store')
        })
        .handler(() => null),
    )

    expect((failure as Error).message).toContain('"orders.list"')
  })

  it('clears an earlier field, or one of its parent router, that a function sets to undefined', async () => {
    const router = new Router('/r')
      .detail({ name: 'Outer', description: 'outer' })
      .detail(detail => {
        detail.name = undefined
      })
      .get('/', () => null)
      .group('/nested', nested =>
        nested
          .detail(detail => {
            detail.description = undefined
          })
          .get('/', () => null),
      )

    expect((await detailAt('/r', router)).group).toEqual({ description: 'outer' })
    await app?.close()
    expect((await detailAt('/r/nested', router)).group).toEqual({})
  })

  it('applies a detail added to a router an application already served', async () => {
    const router = new Router('/r').detail({ name: 'First' }).get('/', () => null)
    await detailAt('/r', router)
    await app?.close()

    router.detail({ description: 'Added' })

    expect((await detailAt('/r', router)).group).toEqual({ name: 'First', description: 'Added' })
  })

  // A decorated class is served by every default container built after it: this one runs last, with its own.
  it('gives a router a controller’s plugin mounts the controller’s detail, without running it again', async () => {
    const configure = vi.fn((detail: RouteGroupDetail) => {
      detail.internal = true
    })
    const describeGroup = (target: Function, context: ClassDecoratorContext) =>
      configureRouteGroup(context, target, group => group.detail(configure))
    const seen: unknown[] = []

    @Controller('/pets')
    @describeGroup
    @Use(({ server }) => {
      server.mount(new Router('/plugged').get('/', () => null))
    })
    class Pets {
      @Get('/')
      list() {
        return []
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Pets, t => t.toSelf().labels(Keys.CONTROLLER))
    const built = createWebApplication({ adapter: adapter(), container }).use(({ server }) => {
      server.onRoute(route => void seen.push([route.url, route.group.detail]))
    })
    app = built
    await built.bootstrap()

    expect(seen).toEqual([
      ['/pets', { internal: true }],
      ['/pets/plugged', { internal: true }],
    ])
    expect(configure).toHaveBeenCalledTimes(1)
  })
})
