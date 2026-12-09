import type { ConfigDefinition } from '@caffeinejs/application/config'
import { token } from '@caffeinejs/di'

import { createWebApplication } from '../../application.js'
import { Authentication, cors, type HTTPPlugin, type HTTPPluginConfigurer, type IContext } from '../../index.js'

declare const config: ConfigDefinition<{ app: { x: number } }>
declare function probe<C = unknown>(configure: HTTPPluginConfigurer<object, C>): HTTPPlugin<C>
// Hoisted so a refused call fits on the line its @ts-expect-error covers.
const probed = probe(() => undefined)

type AppConfig = { app: { x: number } }

const kTyped = token<HTTPPlugin<AppConfig>>('typed')

class Stamp {
  register(): void {
    return undefined
  }
}

// A listener's use() takes what the application's takes, typed against the application's configuration.
createWebApplication({ config }).listener('a', l => {
  l.use(probed)
  l.use(() => undefined)
  l.use(async () => undefined)
  l.use(context => {
    context.server.onRequest(() => undefined)
  })
  l.use(kTyped)

  // @ts-expect-error A plugin is a function, not a class
  l.use(Stamp)
  // @ts-expect-error A plugin is a function, not an object with register
  l.use({ register: () => undefined })
  // @ts-expect-error A function of (ctx, next) is not a plugin
  l.use((_ctx: IContext, next: () => void) => next())
  // @ts-expect-error A feature is installed with .install(...), not used
  l.use(Authentication(() => undefined))
  // @ts-expect-error A plugin takes no path
  l.use('/a', probed)
  // @ts-expect-error The factory is called: a plugin is what it returns
  l.use(() => cors())
  // @ts-expect-error A plugin typed for another configuration
  l.use(probe<{ audit: { on: boolean } }>(() => undefined))
})
