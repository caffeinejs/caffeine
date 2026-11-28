import type { RunInfo } from '@caffeinejs/application'
import type { ConfigDefinition, ConfigSnapshot } from '@caffeinejs/application/config'
import { token } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import { createWebApplication, type WebApplication } from './application.js'
import type { FetchAdapter } from './core/server/hosting.js'
import {
  ErrWaitUntilClosed,
  Router,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
  type IContext,
  type MiddlewareFn,
  type MiddlewareOptions,
  type Next,
  type ServerAddress,
  type ServerContext,
} from './index.js'
import { bun } from './platform/bun/index.js'
import { node } from './platform/node.testkit.js'

/** What an application under no adapter is typed as: no server, no listen options. */
const app = createWebApplication()

expectTypeOf(app.instance).toEqualTypeOf<undefined>()
expectTypeOf(app.run()).resolves.toEqualTypeOf<RunInfo>()
expectTypeOf(app.mount(new Router('/y'))).toEqualTypeOf<WebApplication<never, never, unknown, FetchAdapter>>()

expectTypeOf<IContext['server']>().toEqualTypeOf<ServerContext>()
expectTypeOf<ServerContext>().toEqualTypeOf<{
  readonly remoteAddress: string | undefined
  readonly waitUntil?: (work: Promise<unknown>) => void
}>()
expectTypeOf<ErrWaitUntilClosed>().toExtend<Error>()
expectTypeOf(app.fetch).toEqualTypeOf<(request: Request, ...runtime: unknown[]) => Response | Promise<Response>>()
expectTypeOf(app.request).toEqualTypeOf<(input: Request | string | URL, init?: RequestInit) => Promise<Response>>()

// @ts-expect-error A Node (req, res, next) middleware is not a middleware.
app.use((_req: { url?: string }, _res: { end(): void }, next: () => void) => next())

app.server(() => ({
  fetchWaitUntil: runtime => {
    expectTypeOf(runtime).toEqualTypeOf<readonly unknown[]>()

    if (runtime.length === 0) {
      return undefined
    }

    return work => {
      expectTypeOf(work).toEqualTypeOf<Promise<unknown>>()
    }
  },
}))

// @ts-expect-error The resolver returns a host binding or undefined.
app.server(() => ({ fetchWaitUntil: () => true }))

// @ts-expect-error The Node listener owns its background work.
createWebApplication({ adapter: node() }).server(() => ({ fetchWaitUntil: () => undefined }))

// @ts-expect-error The Bun listener owns its background work.
createWebApplication({ adapter: bun() }).server(() => ({ fetchWaitUntil: () => undefined }))

// Naming the configuration's type keeps the no-adapter types.
expectTypeOf(createWebApplication<{ a: 1 }>().instance).toEqualTypeOf<undefined>()

// @ts-expect-error No adapter, no socket: run() takes no listen options.
void app.run({ port: 0 })

// @ts-expect-error No adapter, no socket: the settings take no listen section.
app.server(() => ({ listen: { port: 0 } }))

// @ts-expect-error No adapter, no socket: a listener's settings take no listen section either.
app.listener('a', l => l.server(() => ({ listen: { port: 0 } })))

// @ts-expect-error The runtime gives no peer address, so trustProxy is a boolean.
app.server(() => ({ trustProxy: 'loopback' }))

// @ts-expect-error No adapter builds no server to hand over.
app.serverCallback(() => undefined)

// A bare WebApplication takes an application on any adapter.
const anyApp: WebApplication[] = [
  app,
  createWebApplication({ adapter: node() }),
  createWebApplication({ adapter: bun() }),
]
void anyApp

// A bare WebApplication does not know its adapter: its run() may resolve with where it listens, or not.
declare const bare: WebApplication
expectTypeOf(bare.run()).resolves.toEqualTypeOf<RunInfo & { readonly address?: ServerAddress }>()

// What `use()` and `useFn()` take: a function is a middleware, a plugin is an object, and a plugin takes no path and no
// hook point.
declare const config: ConfigDefinition<{ app: { x: number } }>
const typed = createWebApplication({ config })
type Cfg = ConfigSnapshot<{ app: { x: number } }>
type Ctx0 = IContext<Record<never, never>, Record<never, never>>
declare function probe<C = unknown>(configure: HTTPPluginConfigurer<object, C>): HTTPPlugin<C>
declare function rateLimit(n: number): MiddlewareFn
declare const tenancy: MiddlewareFn<{ tenant: string }>

class Stamp {
  register(_context: HTTPSetupContext): void {
    return undefined
  }
}
class Tagger {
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
class Audit {
  register(_context: HTTPSetupContext<{ audit: { on: boolean } }>): void {
    return undefined
  }
  handle(_ctx: IContext, next: Next): void {
    next()
  }
}
class TypedBoth {
  register(_context: HTTPSetupContext<{ app: { x: number } }>): void {
    return undefined
  }
  handle(_ctx: IContext, next: Next): void {
    next()
  }
}
const kStamp = token<Stamp>('stamp')
const kTagger = token<Tagger>('tagger')

typed.use((ctx, next) => {
  expectTypeOf(ctx).toEqualTypeOf<Ctx0>()
  next()
})
typed.use(ctx => {
  expectTypeOf(ctx).toEqualTypeOf<Ctx0>()
})
typed.use(tenancy)
typed.use(ctx => ctx.status(401).body('no'))
typed.use(() => {
  throw new Error('closed')
})
typed.use(async (_ctx, next) => {
  next()
})
typed.use((_ctx, next) => setTimeout(next, 1))
typed.use(
  probe((_b, { config }) => {
    expectTypeOf(config).toEqualTypeOf<Cfg>()
  }),
)
typed.use(
  '/a',
  (ctx, next) => {
    expectTypeOf(ctx).toEqualTypeOf<Ctx0>()
    next()
  },
  { hook: 'onSend' },
)
typed.use({
  register(context) {
    expectTypeOf(context.config).toEqualTypeOf<Cfg>()
  },
})
typed.use(kStamp).use(kTagger).use(Stamp).use(Tagger).use(new Stamp()).use(new Tagger())
typed.use('/a', Tagger)
typed.use('/a', kTagger, { hook: 'onSend' })
typed.use(new Tagger(), { hook: 'onSend' })
typed.use('/a', new Both())
typed.use(Both, { hook: 'onSend' })

typed.useFn(({ config }) => {
  expectTypeOf(config).toEqualTypeOf<Cfg>()
  return new Stamp()
})
typed.useFn(({ server }) => {
  server.mount()
})
typed.useFn('/api', ({ config }) => {
  expectTypeOf(config).toEqualTypeOf<Cfg>()
  return rateLimit(1)
})
typed.useFn(({ config }) => rateLimit(config.app.x), { hook: 'preHandler' })
typed.useFn('/api', ({ server }) => {
  server.hook('onRequest', () => undefined)
  return rateLimit(1)
})
typed.useFn(() => ({
  handle(ctx, next) {
    expectTypeOf(ctx).toEqualTypeOf<Ctx0>()
    next()
  },
}))
typed.useFn(() => (ctx, next) => {
  expectTypeOf(ctx).toEqualTypeOf<Ctx0>()
  next()
})

// A plugin class or key typed against the application's configuration, and a register written as a field.
class TypedStamp {
  register(context: HTTPSetupContext<{ app: { x: number } }>): void {
    expectTypeOf(context.config).toEqualTypeOf<Cfg>()
  }
}
class FieldStamp {
  register = (_context: HTTPSetupContext): void => undefined
}
typed.use(TypedStamp).use(token<TypedStamp>('typed-stamp')).use(FieldStamp)

// A middleware returning `any`, as one wrapping an untyped library does.
declare function untyped(ctx: unknown, next: unknown): any
declare const anyMiddleware: (ctx: IContext, next: Next) => any
typed.use((ctx, next) => untyped(ctx, next))
typed.use(anyMiddleware)
typed.use('/a', (ctx, next) => untyped(ctx, next))
typed.use(async (ctx, next) => untyped(ctx, next) as Promise<any>)
new Router().use((ctx, next) => untyped(ctx, next))

// Options that may be undefined, with a factory that returns a middleware.
declare const options: MiddlewareOptions | undefined
typed.useFn(() => rateLimit(1), options)

new Router().vars<{ tenant: string }>().use((ctx, next) => {
  expectTypeOf(ctx.state.get('tenant')).toEqualTypeOf<string | undefined>()
  next()
})

// @ts-expect-error A function given to use() is a middleware: it may not return a plugin
typed.use(({ config: _config }) => new Stamp())
// @ts-expect-error A function given to use() is a middleware: it may not return a plugin
typed.use(() => new Stamp())
// @ts-expect-error A function given to use() is a middleware: it may not return a plugin
typed.use(async () => new Stamp())
// @ts-expect-error A function given to use() is a middleware: it may not return a middleware
typed.use(() => new Tagger())
// @ts-expect-error A function given to use() is a middleware: it may not return a middleware
typed.use(() => (_ctx: Ctx0, next: Next) => next())
// @ts-expect-error The package function must be called
typed.use(probe)
// @ts-expect-error A function given to use() takes (ctx, next)
typed.use((_context: HTTPSetupContext) => undefined)
// @ts-expect-error useFn() takes a function
typed.useFn(new Stamp())

declare const forTyped: HTTPPlugin<{ app: { x: number } }>
// @ts-expect-error A router's plugin has no application configuration
new Router().use(forTyped)

const probed = probe(() => undefined)
// @ts-expect-error A plugin takes no path
typed.use('/public', probed)
// @ts-expect-error A plugin takes no path
typed.use('/a', { register: () => undefined })
// @ts-expect-error A plugin takes no path
typed.use('/a', new Stamp())
// @ts-expect-error A plugin takes no path
typed.use('/a', Stamp)
// @ts-expect-error A plugin takes no path
typed.use('/a', kStamp)
// @ts-expect-error A plugin takes no path
new Router().use('/a', probed)

// @ts-expect-error A plugin takes no hook point
typed.use(probed, { hook: 'preHandler' })
// @ts-expect-error A plugin takes no hook point
typed.use(Stamp, { hook: 'preHandler' })
// @ts-expect-error A plugin takes no hook point
typed.use(kStamp, { hook: 'preHandler' })

// @ts-expect-error With a path or a hook point, a useFn factory returns a middleware
typed.useFn('/a', () => new Stamp())
// @ts-expect-error With a path or a hook point, a useFn factory returns a middleware
typed.useFn('/a', ({ server }) => {
  server.mount()
})
// @ts-expect-error With a path or a hook point, a useFn factory returns a middleware
typed.useFn(() => probe(() => undefined), { hook: 'preHandler' })

// An object with both members, written inline, is typed as both; a register typed for another configuration is refused
// wherever a middleware object, class or key is taken.
typed.use({
  register(context) {
    expectTypeOf(context.config).toEqualTypeOf<Cfg>()
  },
  handle(ctx, next) {
    expectTypeOf(ctx).toEqualTypeOf<Ctx0>()
    next()
  },
})
typed.use('/api', {
  register(context) {
    expectTypeOf(context.config).toEqualTypeOf<Cfg>()
  },
  handle(_ctx, next) {
    next()
  },
})
typed.use(
  {
    register() {
      return undefined
    },
    handle(_ctx, next) {
      next()
    },
  },
  { hook: 'onSend' },
)
typed.useFn('/a', () => ({
  register() {
    return undefined
  },
  handle(_ctx: IContext, next: Next) {
    next()
  },
}))
typed.use('/a', token<Both>('both'))
typed.use(TypedBoth, { hook: 'onSend' })
typed.useFn('/a', () => new TypedBoth())

// @ts-expect-error A register typed for another configuration
typed.use(new Audit())
// @ts-expect-error A register typed for another configuration
typed.use('/a', new Audit())
// @ts-expect-error A register typed for another configuration
typed.use(Audit)
// @ts-expect-error A register typed for another configuration
typed.useFn('/a', () => new Audit())
// @ts-expect-error A register typed for another configuration
typed.useFn(() => new Audit(), { hook: 'onSend' })
// @ts-expect-error A register typed for another configuration
typed.useFn(() => new Audit())
// @ts-expect-error A register typed for another configuration
typed.use('/a', token<Audit>('audit'))
// @ts-expect-error A register typed for another configuration
typed.use(token<Audit>('audit2'))

// A handle beside register is a middleware's, so one that cannot take (ctx, next) is refused, plugin or not.
const misnamed = {
  register(): void {
    return undefined
  },
  handle(value: number): string {
    return value.toFixed(2)
  },
}
// @ts-expect-error A handle beside register takes (ctx, next)
typed.use(misnamed)
// @ts-expect-error A handle beside register takes (ctx, next)
typed.useFn(() => misnamed)
