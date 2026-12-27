import { Scopes } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../../application.js'
import {
  blend,
  Guards,
  Router,
  type AnyRouter,
  type HTTPPlugin,
  type IContext,
  type WebApplication,
} from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'

let app: WebApplication<any, any, any> | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

async function serve(router: AnyRouter, configure: (app: WebApplication) => unknown = () => undefined) {
  const built = createWebApplication({ adapter: adapter() }).mount(router)
  app = built
  configure(built)
  await built.bootstrap()
  return built
}

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('Router.vars', () => {
  it('gives the handler what the function returned, computed once per request', async () => {
    let calls = 0
    const router = new Router('/pets')
      .vars(ctx => {
        calls++
        return { tenant: ctx.req.header('x-tenant') }
      })
      .guards([ctx => ctx.vars.tenant !== undefined])
      .get('/', ctx => ({ tenant: ctx.vars.tenant }))
    const built = await serve(router)

    const res = await built.request('/pets', { headers: { 'x-tenant': 'acme' } })

    expect(await res.json()).toEqual({ tenant: 'acme' })
    expect(calls).toBe(1)
  })

  it('runs between the hooks of plugins and those of the router, ahead of every guard', async () => {
    const trace: string[] = []
    const step = (name: string) => () => void trace.push(name)
    const plugin: HTTPPlugin = ({ server }) => {
      server.onRequest(step('plugin onRequest'))
      server.onBeforeValidation(step('plugin onBeforeValidation'))
    }
    const router = new Router('/pets')
      .use(plugin)
      .onRequest(step('router onRequest'))
      .onBeforeValidation(step('router onBeforeValidation'))
      .guards([() => trace.push('router guard') > 0])
      .vars(() => {
        trace.push('vars')
        return {}
      })
    router.post('/').handler(step('handler'))
    const built = await serve(router, a => a.install(Guards(g => g.global(() => trace.push('global guard') > 0))))

    await built.request('/pets', post({}))

    expect(trace).toEqual([
      'plugin onRequest',
      'router onRequest',
      'plugin onBeforeValidation',
      'vars',
      'global guard',
      'router guard',
      'router onBeforeValidation',
      'handler',
    ])
  })

  it('runs an outer router first and the route last, each reading what came before it', async () => {
    const nested = new Router('/api')
      .vars(() => ({ path: ['outer'] }))
      .group('/pets', pets =>
        pets
          .vars(ctx => ({ path: [...ctx.vars.path, 'nested'] }))
          .get('/')
          .vars(ctx => ({ path: [...ctx.vars.path, 'route'] }))
          .handler(ctx => ctx.vars.path),
      )
    const built = await serve(nested)

    expect(await (await built.request('/api/pets')).json()).toEqual(['outer', 'nested', 'route'])
  })

  it('reaches the routes of a router mounted under it', async () => {
    const pets = new Router('/pets').vars<{ tenant: string }>().get('/', ctx => ({ tenant: ctx.vars.tenant }))
    const built = await serve(new Router('/api').vars(() => ({ tenant: 'acme' })).mount(pets))

    expect(await (await built.request('/api/pets')).json()).toEqual({ tenant: 'acme' })
  })

  it("reaches the routes an onRoute hook mounts at the router's place", async () => {
    const late = new Router('/late').vars<{ tenant: string }>().get('/', ctx => ({ tenant: ctx.vars.tenant }))
    const router = new Router('/api').vars(() => ({ tenant: 'acme' })).get('/', () => 'ok')
    const built = await serve(router, a =>
      a.onRoute((route, { server }) => {
        if (route.url === '/api') {
          server.mount(late)
        }
      }),
    )

    expect(await (await built.request('/api/late')).json()).toEqual({ tenant: 'acme' })
  })

  it('does not run a function of one route for another', async () => {
    let calls = 0
    const router = new Router('/pets')
      .get('/one')
      .vars(() => ({ calls: ++calls }))
      .handler(() => 'one')
      .get('/two')
      .handler(() => 'two')
    const built = await serve(router)

    expect(await (await built.request('/pets/two')).text()).toBe('two')
    expect(calls).toBe(0)
  })

  it('hands the function its services, and the handler none of them', async () => {
    class Session {}
    const router = new Router('/pets')
      .vars({ session: Session }, (_ctx, { session }) => ({ session }))
      .get('/services')
      .handler((_ctx, deps) => ({ deps: deps === undefined ? 'none' : 'some' }))
      .get('/scoped')
      .inject({ session: Session })
      .handler((ctx, deps) => ({ same: ctx.vars.session === deps.session }))
    const built = await serve(router, a => a.container.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST)))

    expect(await (await built.request('/pets/services')).json()).toEqual({ deps: 'none' })
    expect(await (await built.request('/pets/scoped')).json()).toEqual({ same: true })
  })

  it("hands a route's function its own services, and the handler none of them", async () => {
    class Greeter {
      greet(name: string): string {
        return `hello ${name}`
      }
    }
    const router = new Router('/pets')
      .get('/')
      .vars({ greeter: Greeter }, (_ctx, { greeter }) => ({ greeting: greeter.greet('Rex') }))
      .handler((ctx, deps) => ({ greeting: ctx.vars.greeting, deps: deps === undefined ? 'none' : 'some' }))
    const built = await serve(router, a => a.container.bind(Greeter, t => t.toSelf()))

    expect(await (await built.request('/pets')).json()).toEqual({ greeting: 'hello Rex', deps: 'none' })
  })

  it('hands the function what was injected before it, whatever is injected later under the same name', async () => {
    class A {
      readonly name = 'a'
    }
    class B {
      readonly name = 'b'
    }
    const router = new Router('/pets')
      .inject({ repo: A })
      .vars((_ctx, { repo }) => ({ seen: repo.name }))
      .inject({ repo: B })
      .get('/', (ctx, { repo }) => ({ vars: ctx.vars.seen, handler: repo.name }))
    const built = await serve(router, a => {
      a.container.bind(A, t => t.toSelf())
      a.container.bind(B, t => t.toSelf())
    })

    expect(await (await built.request('/pets')).json()).toEqual({ vars: 'a', handler: 'b' })
  })

  it('hands a route and a nested group what was injected when they were opened', async () => {
    class A {
      readonly name = 'a'
    }
    class B {
      readonly name = 'b'
    }
    const router = new Router('/pets')
      .inject({ repo: A })
      .get('/')
      .vars((_ctx, { repo }) => ({ seen: repo.name }))
      .handler((ctx, { repo }) => ({ vars: ctx.vars.seen, handler: repo.name }))
      .group('/nested', nested =>
        nested
          .vars((_ctx, { repo }) => ({ seen: repo.name }))
          .get('/', (ctx, { repo }) => ({ vars: ctx.vars.seen, handler: repo.name })),
      )
      .inject({ repo: B })
      .get('/later', (_ctx, { repo }) => ({ handler: repo.name }))
    const built = await serve(router, a => {
      a.container.bind(A, t => t.toSelf())
      a.container.bind(B, t => t.toSelf())
    })

    expect(await (await built.request('/pets')).json()).toEqual({ vars: 'a', handler: 'a' })
    expect(await (await built.request('/pets/nested')).json()).toEqual({ vars: 'a', handler: 'a' })
    expect(await (await built.request('/pets/later')).json()).toEqual({ handler: 'b' })
  })

  // The types of what is written before an injection do not name it, so it must not be there either.
  it('hands a service first injected later only to what is written after it, and to mounted routers', async () => {
    class Audit {}
    const names = (deps: object | undefined) => Object.keys(deps ?? {})
    const seen: Record<string, string[]> = {}
    const open = <R extends Router<any, any, any, any, any>>(router: R, name: string) =>
      router
        .get(`/${name}`)
        .vars((_ctx, deps) => {
          seen[`${name} vars`] = names(deps)
          return {}
        })
        .guards([(_ctx, deps) => (seen[`${name} guard`] = names(deps)) !== undefined])
        .handler((_ctx, deps) => void (seen[`${name} handler`] = names(deps)))
    const router = new Router('/pets')
    open(router, 'before')
    router.group('/group', group => {
      group.guards([(_ctx, deps) => (seen['group guard'] = names(deps)) !== undefined])
      open(group, 'grouped')
      group.group('/inner', inner => open(inner, 'inner'))
    })
    const mounted = new Router('/mounted')
    open(mounted, 'mounted')
    router.mount(mounted)
    router.inject({ audit: Audit })
    open(router, 'after')
    const outer = new Router().inject({ outer: Audit }).mount('/v1', router)
    const built = await serve(outer, a => a.container.bind(Audit, t => t.toSelf()))

    for (const path of ['before', 'group/grouped', 'group/inner/inner', 'mounted/mounted', 'after']) {
      expect((await built.request(`/v1/pets/${path}`)).status).toBe(200)
    }

    const given = (name: string, deps: string[]) => ({
      [`${name} vars`]: deps,
      [`${name} guard`]: deps,
      [`${name} handler`]: deps,
    })
    expect(seen).toEqual({
      ...given('before', ['outer']),
      'group guard': ['outer'],
      ...given('grouped', ['outer']),
      ...given('inner', ['outer']),
      ...given('mounted', ['outer', 'audit']),
      ...given('after', ['outer', 'audit']),
    })
  })

  it('ends a request the function answered: no guard and no handler runs', async () => {
    const trace: string[] = []
    const router = new Router('/pets')
      .vars(ctx => ctx.notFound())
      .guards([() => trace.push('guard') > 0])
      .get('/', () => trace.push('handler'))
    const built = await serve(router)

    expect((await built.request('/pets')).status).toBe(404)
    expect(trace).toEqual([])
  })

  it.each(['thrown', 'rejected'])('hands the error handlers the error a function %s', async how => {
    const failure = new Error('no tenant')
    const seen: unknown[] = []
    const router = new Router('/pets')
      .vars((): Record<string, unknown> | Promise<Record<string, unknown>> => {
        if (how === 'thrown') {
          throw failure
        }
        return Promise.reject(failure)
      })
      .onError((_ctx, err) => void seen.push(err))
      .get('/', () => 'ok')
    const built = await serve(router)

    expect((await built.request('/pets')).status).toBe(500)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(failure)
  })

  it('awaits a promise, and leaves the body what the client sent', async () => {
    const router = new Router('/pets')
      .vars(async ctx => {
        await Promise.resolve()
        return { sent: ctx.req.body() }
      })
      .post('/', ctx => ({ body: ctx.req.body(), sent: ctx.vars.sent }))
    const built = await serve(router)

    const res = await built.request('/pets', post({ name: 'Rex' }))

    expect(await res.json()).toEqual({ body: { name: 'Rex' }, sent: { name: 'Rex' } })
  })

  it('keeps the values and the scoped services of two requests at once apart', async () => {
    let sessions = 0
    class Session {
      readonly id = ++sessions
    }
    const bothStarted = Promise.withResolvers<void>()
    let started = 0
    const router = new Router('/pets')
      .vars({ session: Session }, async (ctx, deps) => {
        const before = deps.session.id
        if (++started === 2) {
          bothStarted.resolve()
        }
        await bothStarted.promise
        return { who: ctx.req.header('x-who'), before, after: deps.session.id }
      })
      .get('/', ctx => ({ who: ctx.vars.who, before: ctx.vars.before, after: ctx.vars.after }))
    const built = await serve(router, a => a.container.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST)))

    const [ana, bob] = await Promise.all(
      ['ana', 'bob'].map(async who => (await built.request('/pets', { headers: { 'x-who': who } })).json()),
    )

    expect([ana, bob]).toEqual([
      { who: 'ana', before: 1, after: 1 },
      { who: 'bob', before: 2, after: 2 },
    ])
  })

  it.each([
    ['an onBeforeValidation hook of a plugin', '{}', ['onSend undefined']],
    ['a body that does not parse', '{', ['onError undefined', 'onSend undefined']],
  ])('leaves the values undefined where a request ended by %s still goes', async (by, body, expected) => {
    const trace: string[] = []
    const plugin: HTTPPlugin = ({ server }) => {
      server.onBeforeValidation(ctx => void (by === 'an onBeforeValidation hook of a plugin' && ctx.notFound()))
    }
    const step = (name: string) => (ctx: IContext<{ tenant?: string }>) => void trace.push(`${name} ${ctx.vars.tenant}`)
    const router = new Router('/pets')
      .use(plugin)
      .vars(() => ({ tenant: 'acme' }))
      .onBeforeValidation(step('onBeforeValidation'))
      .onBeforeHandler(step('onBeforeHandler'))
      .onBeforeSerialization(step('onBeforeSerialization'))
      .onError(step('onError'))
      .onSend(step('onSend'))
      .post('/', step('handler'))
    const built = await serve(router)

    await built.request('/pets', { ...post({}), body })

    expect(trace).toEqual(expected)
  })

  // The type says the value is there, so no handler may run without it.
  it('ends a request whose function returned the context with a status alone, sending no body', async () => {
    let handled = 0
    const router = new Router('/pets')
      .vars(async ctx => {
        const tenant = await Promise.resolve(ctx.req.header('x-tenant'))
        return tenant === undefined ? ctx.status(404) : { tenant }
      })
      .get('/', ctx => {
        handled++
        return ctx.vars.tenant.toUpperCase()
      })
    const built = await serve(router)

    const refused = await built.request('/pets')

    expect([refused.status, await refused.text(), handled]).toEqual([404, '', 0])
    expect(await (await built.request('/pets', { headers: { 'x-tenant': 'acme' } })).text()).toBe('ACME')
  })

  it('gives a router mounted under two others what each place adds, and nothing of the other', async () => {
    const shared = new Router('/shared').get('/', ctx => Object.entries(ctx.vars))
    const built = await serve(
      new Router()
        .mount(new Router('/a').vars(() => ({ a: 1 })).mount(shared))
        .mount(new Router('/b').vars(() => ({ b: 2 })).mount(shared)),
    )

    expect(await (await built.request('/a/shared')).json()).toEqual([['a', 1]])
    expect(await (await built.request('/b/shared')).json()).toEqual([['b', 2]])
  })

  it('does not run for a route opened on a blend of its router', async () => {
    let calls = 0
    const pets = new Router('/pets').vars(() => ({ calls: ++calls })).get('/', ctx => Object.entries(ctx.vars))
    const built = await serve(blend(pets).get('/beside', ctx => Object.entries(ctx.vars)))

    expect(await (await built.request('/beside')).json()).toEqual([])
    expect(await (await built.request('/pets')).json()).toEqual([['calls', 1]])
  })
})
