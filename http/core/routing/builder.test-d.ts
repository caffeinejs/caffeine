import type { HTTPPlugin, HTTPPluginConfigurer, HTTPSetupContext, RouteGroupBuilder } from '../../index.js'

declare const group: RouteGroupBuilder
declare function probe<C = unknown>(configure: HTTPPluginConfigurer<object, C>): HTTPPlugin<C>

class Stamp {
  register(_context: HTTPSetupContext): void {
    return undefined
  }
}

// A route group's use() takes what @Use takes: a function is a middleware, never a factory of the setup context.
group.use(probe(() => undefined))
group.use((_ctx, next) => next())
group.use({
  register() {
    return undefined
  },
  handle(_ctx, next) {
    next()
  },
})

// @ts-expect-error A function given to use() is a middleware
group.use((context: HTTPSetupContext) => {
  context.server.mount()
})
// @ts-expect-error A function given to use() is a middleware
group.use(() => new Stamp())

const misnamed = {
  register(): void {
    return undefined
  },
  handle(value: number): string {
    return value.toFixed(2)
  },
}
// @ts-expect-error A handle beside register takes (ctx, next)
group.use(misnamed)
