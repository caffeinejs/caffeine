import type { RunInfo } from '@caffeinejs/application'
import type { ConfigDefinition, ConfigSnapshot } from '@caffeinejs/application/config'
import { token } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import { createWebApplication, type WebApplication } from './application.js'
import { cors } from './core/cors/cors.js'
import type { FetchAdapter } from './core/server/hosting.js'
import {
  Authentication,
  CorrelationIDProvider,
  ErrWaitUntilClosed,
  Router,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
  type IContext,
  type ServerAddress,
  type ServerContext,
} from './index.js'
import { adapter } from './platform/adapter.testkit.js'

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

// @ts-expect-error A Node (req, res, next) handler is not a plugin.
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
createWebApplication({ adapter: adapter() }).server(() => ({ fetchWaitUntil: () => undefined }))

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

// The host listens, so the result has no address, under an adapter that listens too.
const hosted = createWebApplication({ adapter: adapter() })
expectTypeOf<Parameters<typeof hosted.runHosted>>().toEqualTypeOf<[]>()
expectTypeOf(hosted.runHosted()).resolves.toEqualTypeOf<RunInfo>()
expectTypeOf(hosted.runHosted()).resolves.not.toHaveProperty('address')

// A bare WebApplication takes an application on any adapter.
const anyApp: WebApplication[] = [app, createWebApplication({ adapter: adapter() })]
void anyApp

// A bare WebApplication does not know its adapter: its run() may resolve with where it listens, or not.
declare const bare: WebApplication
expectTypeOf(bare.run()).resolves.toEqualTypeOf<RunInfo & { readonly address?: ServerAddress }>()

// What `use()` takes: a function, async or not, or the key it is bound to, typed against the application's
// configuration; never a class, an object, a path or a hook point.
declare const config: ConfigDefinition<{ app: { x: number } }>
const typed = createWebApplication({ config })
type Cfg = ConfigSnapshot<{ app: { x: number } }>
declare function probe<C = unknown>(configure: HTTPPluginConfigurer<object, C>): HTTPPlugin<C>
// Hoisted so a refused call fits on the line its @ts-expect-error covers.
const probed = probe(() => undefined)
const feature = Authentication(a => a.default('Bearer'))

class Stamp {
  register(_context: HTTPSetupContext): void {
    return undefined
  }
}
class Audit {
  register(_context: HTTPSetupContext<{ audit: { on: boolean } }>): void {
    return undefined
  }
}
const kTyped = token<HTTPPlugin<{ app: { x: number } }>>('typed-plugin')

typed.use(context => {
  expectTypeOf(context.config).toEqualTypeOf<Cfg>()
})
typed.use(async ({ config }) => {
  expectTypeOf(config).toEqualTypeOf<Cfg>()
})
typed.use(({ server }) => {
  server.mount()
})
typed.use(
  probe((_b, { config }) => {
    expectTypeOf(config).toEqualTypeOf<Cfg>()
  }),
)
typed.use(kTyped)
// @ts-expect-error A key bound to something other than a plugin
typed.use(token<number>('count'))
// @ts-expect-error A key to a plugin requiring another configuration
typed.use(token<HTTPPlugin<{ audit: { on: boolean } }>>('audit'))

declare const forTyped: HTTPPlugin<{ app: { x: number } }>
// @ts-expect-error A router's plugin has no application configuration
new Router().use(forTyped)

// @ts-expect-error A plugin requiring another configuration
typed.use((_context: HTTPSetupContext<{ audit: { on: boolean } }>) => undefined)
// @ts-expect-error The package function must be called
typed.use(probe)
// @ts-expect-error A class is not a plugin
typed.use(Stamp)
// @ts-expect-error An object with register is not a plugin
typed.use(new Stamp())
// @ts-expect-error An object with register is not a plugin
typed.use({ register: () => undefined })
// @ts-expect-error A plugin written for another configuration, as a class
typed.use(Audit)
// @ts-expect-error A function taking the next function is not a plugin
typed.use((_context: HTTPSetupContext<{ app: { x: number } }>, _next: () => void) => undefined)
// @ts-expect-error A feature is installed with .install(...)
typed.use(feature)
// @ts-expect-error A plain string is not a key
typed.use('stamp')
// @ts-expect-error A plugin factory not called is not a plugin
typed.use(() => cors())
// @ts-expect-error A function given to use() may not return a plugin
typed.use(() => new Stamp())
// @ts-expect-error A plugin takes no path
typed.use('/public', probed)
// @ts-expect-error A plugin takes no hook point
typed.use(probed, { hook: 'onBeforeHandler' })

class Fixed extends CorrelationIDProvider {
  get(): string {
    return 'x'
  }
}
class Loose {
  get(): string {
    return 'x'
  }
}

app.correlationID(ctx => {
  expectTypeOf(ctx).toEqualTypeOf<IContext>()
  return ctx.req.id
})
app.correlationID(new Fixed())
app.correlationID(Fixed)
app.correlationID(CorrelationIDProvider)
app.correlationID(token<CorrelationIDProvider>('x'))
// @ts-expect-error A provider gives a string
app.correlationID(() => 1)
// @ts-expect-error A class that does not extend CorrelationIDProvider is not a key
app.correlationID(Loose)
// @ts-expect-error An object that does not extend CorrelationIDProvider is not a provider
app.correlationID(new Loose())
