import type { ConfigDefinition } from '@caffeinejs/application/config'

import { createWebApplication } from '../../application.js'
import type { HTTPPlugin, HTTPPluginConfigurer, HTTPSetupContext, IContext, Next } from '../../index.js'

declare const config: ConfigDefinition<{ app: { x: number } }>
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

// A listener's use() takes what the application's takes, typed against the application's configuration.
createWebApplication({ config }).listener('a', l => {
  l.use({
    register() {
      return undefined
    },
    handle(_ctx, next) {
      next()
    },
  })
  l.use(probed)
  l.use(TypedBoth, { hook: 'onSend' })
  l.useFn('/a', () => new TypedBoth())

  // @ts-expect-error A plugin takes no path
  l.use('/a', probed)
  // @ts-expect-error A plugin takes no hook point
  l.use(probed, { hook: 'onBeforeHandler' })
  // @ts-expect-error A function given to use() is a middleware: it may not return a plugin
  l.use(() => new Stamp())
  // @ts-expect-error A register typed for another configuration
  l.use(new Audit())
})
