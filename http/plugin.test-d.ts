import type { ContextKey } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import type { HTTPPlugin, HTTPPluginConfigurer, HTTPSetupContext, IContext, Next, ScopedServer } from './index.js'

declare const server: ScopedServer<{ app: { x: number } }>
declare function probe<C = unknown>(configure: HTTPPluginConfigurer<object, C>): HTTPPlugin<C>
// Hoisted so a refused call fits on the line its @ts-expect-error covers.
const probed = probe(() => undefined)

class Stamp {
  register(_context: HTTPSetupContext): void {
    return undefined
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

// A plugin's context.server.use() takes what the application's takes, typed against the place's configuration.
server.use({
  register() {
    return undefined
  },
  handle(_ctx, next) {
    next()
  },
})
server.use(probed)
server.use(TypedBoth, { hook: 'onSend' })
server.useFn('/a', () => new TypedBoth())

// @ts-expect-error A plugin takes no path
server.use('/a', probed)
// @ts-expect-error A plugin takes no hook point
server.use(probed, { hook: 'onBeforeHandler' })
// @ts-expect-error A function given to use() is a middleware: it may not return a plugin
server.use(() => new Stamp())
// @ts-expect-error A register typed for another configuration
server.use(new Audit())

// The slot of the request frame, typed on what hooks receive.
expectTypeOf(server.contextKey).toEqualTypeOf<ContextKey<IContext>>()
