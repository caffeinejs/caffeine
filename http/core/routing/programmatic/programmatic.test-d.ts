import { token } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import {
  type AnyRouter,
  Authentication,
  blend,
  type ContextPlatform,
  cors,
  type HTTPPlugin,
  type IContext,
  Router,
  type SendPayload,
  UseGuards,
} from '../../../index.js'

/**
 * `AnyRouter` is what a plugin's `context.server.mount` and the test client take: a router stays one whatever its path,
 * routes and dependencies type it as. Nothing at run time checks it, so `npm run test:typecheck` is the test.
 */

type AppConfig = { app: { x: number } }

const kPlugin = token<HTTPPlugin>('plugin')
const kTyped = token<HTTPPlugin<AppConfig>>('typed')
const audit: HTTPPlugin<{ audit: { on: boolean } }> = () => undefined

class Stamp {
  register(): void {
    return undefined
  }
}

class Greeter {
  greet(): string {
    return 'hi'
  }
}

const typed = new Router('/pets')
  .inject({ greeter: Greeter })
  .get('/:id')
  .handler((ctx, deps) => ({ id: ctx.req.param().id, greeting: deps.greeter.greet() }))

expectTypeOf(typed).toExtend<AnyRouter>()
expectTypeOf(new Router()).toExtend<AnyRouter>()

// @ts-expect-error — a list of routers is not a router.
const _list: AnyRouter = [typed]

// A hook is typed by its point: onSend gets the payload, a router's variables reach its context, and its platform is
// the engine's.
new Router('/hooks')
  .vars<{ tenant: string }>()
  .onSend((ctx, payload) => {
    expectTypeOf(payload).toEqualTypeOf<SendPayload>()
    expectTypeOf(ctx.vars.get('tenant')).toEqualTypeOf<string>()
  })
  .onRequest(ctx => {
    expectTypeOf(ctx.platform).toEqualTypeOf<ContextPlatform>()
  })
  .get('/')
  .onError((_ctx, err) => {
    expectTypeOf(err).toEqualTypeOf<Error>()
  })
  .handler(() => 'ok')

// @ts-expect-error -- onRoute is a server hook: it is added on an application, a listener or a plugin
new Router('/hooks').onRoute(() => undefined)

// A router's use() takes a plugin function, or a key bound to one, and a plugin sees the configuration as `unknown`.
new Router().use(() => undefined)
new Router().use(async () => undefined)
new Router().use(context => {
  context.server.onRequest(() => undefined)
})
new Router().use(kPlugin)

// @ts-expect-error A plugin typed for another configuration
new Router().use(audit)
// @ts-expect-error A key typed for a plugin that requires an application configuration
new Router().use(kTyped)
// @ts-expect-error A plugin is a function, not a class
new Router().use(Stamp)
// @ts-expect-error A plugin is a function, not an object with register
new Router().use({ register: () => undefined })
// @ts-expect-error A function of (ctx, next) is not a plugin
new Router().use((_ctx: IContext, next: () => void) => next())
// @ts-expect-error A feature is installed with .install(...), not used
new Router().use(Authentication(() => undefined))
// @ts-expect-error A plugin takes no path
new Router().use('/a', () => undefined)
// @ts-expect-error The factory is called: a plugin is what it returns
new Router().use(() => cors())

// A route's raw body is read in one of two modes, named each time.
new Router('/raw').post('/').body('buffer')
new Router('/raw').post('/').body('stream')
// @ts-expect-error The mode is required
new Router('/raw').post('/').body()
// @ts-expect-error Not a mode
new Router('/raw').post('/').body('bytes')

// A router, group or mount path holds literal segments only: the routes under it hold the parameters.
new Router('/users')
new Router('/a::b')
declare const runtimePath: string
new Router(runtimePath)
// @ts-expect-error A router path holds no parameter
new Router('/user/:id')
// @ts-expect-error A router path holds no wildcard
new Router('/files/*')
// @ts-expect-error A router path holds no optional segment
new Router('/pets/:id?')
// @ts-expect-error A wildcard before an escaped ":" is still a wildcard
new Router('/files/*/a::b')
// @ts-expect-error A last segment starting with an escaped ":" and ending in "?" is optional
new Router('/::summary?')
// @ts-expect-error Read rooted, as the router reads it
new Router('::summary?')
// @ts-expect-error Read without its trailing "/"
new Router('/::summary?//')
new Router('/a::b?c')
// Each `::` is read on its own, however many the path holds.
new Router(
  '/a::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b::b',
)
// @ts-expect-error A group path holds no parameter
new Router('/users').group('/:id', router => router)
// @ts-expect-error A mount path holds no parameter
new Router('/users').mount('/:id', new Router())
declare const eitherPattern: '/users/:id' | '/teams/:team'
// @ts-expect-error Every path a union names is checked
new Router(eitherPattern)
declare const oneOfTwo: '/users' | '/teams/:team'
// @ts-expect-error Every path a union names is checked
new Router(oneOfTwo)
declare const literalUnion: '/users' | '/teams'
new Router(literalUnion)
// A plugin's group prefix is a router path too.
new Router().extend(group => {
  group.prefix('/tenants')
  // @ts-expect-error A group prefix holds no parameter
  group.prefix('/tenants/:id')
  // @ts-expect-error A group path holds no parameter
  group.path('/tenants/:id')
})

// What a `.vars(...)` function returns is read as it is where the function has run, and as possibly `undefined` at the
// points that may run without it.
interface Tenant {
  readonly name: string
}

class Tenants {
  find(name: string | undefined): Promise<Tenant | undefined> {
    return Promise.resolve(name === undefined ? undefined : { name })
  }
}

const tenanted = new Router('/pets').vars({ tenants: Tenants }, async (ctx, { tenants }) => {
  const tenant = await tenants.find(ctx.req.header('x-tenant'))
  return tenant === undefined ? ctx.notFound() : { tenant }
})

tenanted
  .onRequest(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
  })
  .onSend(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
  })
  .onResponse(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
  })
  .onError(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
  })
  .onRequestAborted(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
  })
  .onRequestEnd(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
  })
  .onBeforeValidation(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant>()
  })
  .onBeforeHandler(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant>()
  })
  .onAfterHandler(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant>()
  })
  .group('/nested', nested =>
    nested
      .onError(ctx => {
        expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
      })
      .get('/', ctx => expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant>()),
  )
  .get('/one')
  .vars(ctx => ({ label: ctx.vars.tenant.name.length }))
  .onError(ctx => {
    expectTypeOf(ctx.vars.label).toEqualTypeOf<number | undefined>()
  })
  .handler(ctx => {
    expectTypeOf(ctx.vars.label).toEqualTypeOf<number>()
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant>()
  })
  .onError(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>()
    // @ts-expect-error Nor on the router the route was opened from
    return void ctx.vars.label
  })
  .get('/two')
  .handler(ctx => {
    expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant>()
    // @ts-expect-error What one route adds is not on the next
    return ctx.vars.label
  })

// A route opened on a blend is not under the routers it combines.
blend(tenanted).get('/beside', ctx => expectTypeOf(ctx.vars.tenant).toEqualTypeOf<Tenant | undefined>())

// It reads the entries of every router of the blend, each as whatever those routers may have set.
blend(
  new Router().vars(() => ({ name: 'Ana', id: 'a' })),
  new Router().vars(() => ({ age: 3, id: 1 })),
  new Router(),
).get('/', ctx => {
  expectTypeOf(ctx.vars.name).toEqualTypeOf<string | undefined>()
  expectTypeOf(ctx.vars.age).toEqualTypeOf<number | undefined>()
  expectTypeOf(ctx.vars.id).toEqualTypeOf<string | number | undefined>()
})

// An entry typed as a union stays one, and still narrows.
type Who = { kind: 'user'; id: string } | { kind: 'guest' }
blend(new Router().vars<Who>()).get('/', ctx => {
  expectTypeOf(ctx.vars.kind).toEqualTypeOf<'user' | 'guest'>()
  if (ctx.vars.kind === 'user') {
    expectTypeOf(ctx.vars.id).toEqualTypeOf<string>()
  }
})
blend(
  new Router().vars((): Who => ({ kind: 'guest' })),
  new Router().vars(() => ({ age: 3 })),
).get('/', ctx => {
  expectTypeOf(ctx.vars.kind).toEqualTypeOf<'user' | 'guest' | undefined>()
  expectTypeOf(ctx.vars.age).toEqualTypeOf<number | undefined>()
})

// Each call adds to what the ones before it declared, one that only answers adds nothing.
new Router()
  .vars<{ a: string }>()
  .vars<{ b: number }>()
  .vars(ctx => ctx.notFound())
  .onError(ctx => {
    expectTypeOf(ctx.vars.a).toEqualTypeOf<string>()
  })
  .get('/', ctx => {
    expectTypeOf(ctx.vars.a).toEqualTypeOf<string>()
    expectTypeOf(ctx.vars.b).toEqualTypeOf<number>()
  })
  .group('/nested', nested =>
    nested.vars<{ c: boolean }>().get('/', ctx => {
      expectTypeOf(ctx.vars.a).toEqualTypeOf<string>()
      expectTypeOf(ctx.vars.c).toEqualTypeOf<boolean>()
    }),
  )

// Without services, a function and a guard are handed what was injected before them.
new Router()
  .inject({ greeter: Greeter })
  .vars((_ctx, { greeter }) => ({ greeting: greeter.greet() }))
  .guards([(ctx, { greeter }) => greeter.greet() === ctx.vars.greeting])

// @ts-expect-error A function that returns nothing adds nothing
new Router().vars(() => undefined)
// @ts-expect-error A promise of nothing adds nothing either
new Router().vars(async () => undefined)
// @ts-expect-error A Response answers a request from a handler, not from here: the request would go on
new Router().vars(() => new Response(null, { status: 401 }))
// @ts-expect-error An error is thrown, not returned
new Router().vars(async () => new Error('no tenant'))

// A guard function goes only where what it reads is there.
const ofTenant = (ctx: IContext<{ tenant: Tenant }>) => ctx.vars.tenant.name === 'acme'

tenanted.guards([ofTenant])
tenanted.configType<AppConfig>().guards([ofTenant])
tenanted.get('/').guards([ofTenant])
// @ts-expect-error Nothing adds a tenant to this router
new Router().guards([ofTenant])
// @ts-expect-error Nor to a controller
UseGuards(ofTenant)
// @ts-expect-error A guard answers with a boolean or a GuardResult
new Router().guards([() => 'yes'])
