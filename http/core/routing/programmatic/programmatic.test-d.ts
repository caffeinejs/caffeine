import { token } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import {
  type AnyRouter,
  Authentication,
  type ContextPlatform,
  cors,
  type HTTPPlugin,
  type IContext,
  Router,
  type SendPayload,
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
