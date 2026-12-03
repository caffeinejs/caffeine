import { expectTypeOf } from 'vitest'

import {
  type AnyRouter,
  type ContextPlatform,
  type HTTPSetupContext,
  type IContext,
  type Next,
  Router,
  type SendPayload,
} from '../../../index.js'

/**
 * `AnyRouter` is what a plugin's `context.server.mount` and the test client take: a router stays one whatever its path,
 * routes and dependencies type it as. Nothing at run time checks it, so `npm run test:typecheck` is the test.
 */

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
  .hook('onSend', (ctx, payload) => {
    expectTypeOf(payload).toEqualTypeOf<SendPayload>()
    expectTypeOf(ctx.state.get('tenant')).toEqualTypeOf<string | undefined>()
  })
  .hook('onRequest', ctx => {
    expectTypeOf(ctx.platform).toEqualTypeOf<ContextPlatform>()
  })
  .get('/')
  .hook('onError', (_ctx, err) => {
    expectTypeOf(err).toEqualTypeOf<Error>()
  })
  .handler(() => 'ok')

// @ts-expect-error -- onRoute is a server hook: it is added on an application, a listener or a plugin
new Router('/hooks').hook('onRoute', () => undefined)

// @ts-expect-error A function given to use() takes (ctx, next)
new Router('/u').use((_context: HTTPSetupContext) => undefined)

class Audit {
  register(_context: HTTPSetupContext<{ audit: { on: boolean } }>): void {
    return undefined
  }
  handle(_ctx: IContext, next: Next): void {
    next()
  }
}
class Both {
  register(_context: HTTPSetupContext): void {
    return undefined
  }
  handle(_ctx: IContext, next: Next): void {
    next()
  }
}

// An object with both members is typed as both; a router's plugin sees the configuration as `unknown`.
new Router().use({
  register() {
    return undefined
  },
  handle(_ctx, next) {
    next()
  },
})
new Router().use(new Both())

// @ts-expect-error A register typed for another configuration
new Router().use(new Audit())
// @ts-expect-error A register typed for another configuration
new Router().use('/a', new Audit())
// @ts-expect-error A register typed for another configuration
new Router().use(Audit)
// @ts-expect-error A register typed for another configuration
new Router().useFn(() => new Audit())

// A route's raw body is read in one of two modes, named each time.
new Router('/raw').post('/').body('buffer')
new Router('/raw').post('/').body('stream')
// @ts-expect-error The mode is required
new Router('/raw').post('/').body()
// @ts-expect-error Not a mode
new Router('/raw').post('/').body('bytes')
