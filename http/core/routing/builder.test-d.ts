import { token } from '@caffeinejs/di'

import {
  Authentication,
  cors,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type IContext,
  type RouteGroupBuilder,
} from '../../index.js'

declare const group: RouteGroupBuilder
declare function probe<C = unknown>(configure: HTTPPluginConfigurer<object, C>): HTTPPlugin<C>
// Hoisted so a refused call fits on the line its @ts-expect-error covers.
const probed = probe(() => undefined)

type AppConfig = { app: { x: number } }

const kPlugin = token<HTTPPlugin>('plugin')
const kTyped = token<HTTPPlugin<AppConfig>>('typed')

class Stamp {
  register(): void {
    return undefined
  }
}

// A route group's use() takes what @Use takes: a plugin function, or a key bound to one, never a middleware.
group.use(probe(() => undefined))
group.use(() => undefined)
group.use(async () => undefined)
group.use(context => {
  context.server.mount()
})
group.use(kPlugin)

// @ts-expect-error A key typed for a plugin that requires an application configuration
group.use(kTyped)
// @ts-expect-error A plugin is a function, not a class
group.use(Stamp)
// @ts-expect-error A plugin is a function, not an object with register
group.use({ register: () => undefined })
// @ts-expect-error A function of (ctx, next) is not a plugin
group.use((_ctx: IContext, next: () => void) => next())
// @ts-expect-error A feature is installed with .install(...), not used
group.use(Authentication(() => undefined))
// @ts-expect-error A plugin takes no path
group.use('/a', probed)
// @ts-expect-error The factory is called: a plugin is what it returns
group.use(() => cors())

// A controller's prefix and path hold no parameter, as a router's path holds none.
group.prefix('/tenants')
// @ts-expect-error A group prefix holds no parameter
group.prefix('/tenants/:id')
// @ts-expect-error A group path holds no parameter
group.path('/tenants/:id')
