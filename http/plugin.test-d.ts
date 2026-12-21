import { token, type ContextKey } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import { cors } from './core/cors/cors.js'
import {
  Authentication,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
  type IContext,
  type ScopedServer,
} from './index.js'

type AppConfig = { app: { x: number } }

declare const server: ScopedServer<AppConfig>
declare function probe<C = unknown>(configure: HTTPPluginConfigurer<object, C>): HTTPPlugin<C>
// Hoisted so a refused call fits on the line its @ts-expect-error covers.
const probed = probe(() => undefined)
const feature = Authentication(a => a.default('Bearer'))

class Stamp {
  register(_context: HTTPSetupContext): void {
    return undefined
  }
}

const kTyped = token<HTTPPlugin<AppConfig>>('plugin-test-d.typed')

// A plugin's context.server.use() takes what the application's takes, typed against the place's configuration.
server.use(probed)
server.use(() => undefined)
server.use(async () => undefined)
server.use(({ server: inner }) => {
  inner.onRequest(() => undefined)
})
server.use((_context: HTTPSetupContext<AppConfig>) => undefined)
server.use(kTyped)

// @ts-expect-error A plugin requiring another configuration
server.use((_context: HTTPSetupContext<{ audit: { on: boolean } }>) => undefined)
// @ts-expect-error A class is not a plugin
server.use(Stamp)
// @ts-expect-error An object with register is not a plugin
server.use({ register: () => undefined })
// @ts-expect-error A function taking the next function is not a plugin
server.use((_context: HTTPSetupContext<AppConfig>, _next: () => void) => undefined)
// @ts-expect-error A feature is installed with .install(...)
server.use(feature)
// @ts-expect-error A plain string is not a key
server.use('stamp')
// @ts-expect-error A plugin factory not called is not a plugin
server.use(() => cors())
// @ts-expect-error A plugin takes no path
server.use('/a', probed)

// The slot of the request frame, typed on what hooks receive.
expectTypeOf(server.contextKey).toEqualTypeOf<ContextKey<IContext>>()

// A body parser added through a plugin's server is typed as the application's is.
server.bodyParser('a/b', (_ctx, body) => {
  expectTypeOf(body).toEqualTypeOf<Uint8Array>()
})
server.bodyParser(
  'a/b',
  (_ctx, body) => {
    expectTypeOf(body).toEqualTypeOf<ReadableStream<Uint8Array>>()
  },
  { body: 'stream' },
)
expectTypeOf(server.removeBodyParser('a/b')).toEqualTypeOf<ScopedServer<AppConfig>>()
