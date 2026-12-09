import { token } from '@caffeinejs/di'

import { cors } from '../core/cors/cors.js'
import { Authentication, type HTTPPlugin, type HTTPSetupContext } from '../index.js'
import { Use } from './use.js'

class Stamp {
  register(_context: HTTPSetupContext): void {
    return undefined
  }
}

type AppConfig = { app: { x: number } }

const kPlugin = token<HTTPPlugin>('use-test-d.plugin')
const kTypedPlugin = token<HTTPPlugin<AppConfig>>('use-test-d.typed-plugin')
// Hoisted so a refused call fits on the line its @ts-expect-error covers.
const feature = Authentication(a => a.default('Bearer'))

// @Use takes one plugin, a function, or the key it is bound to; a controller's plugin sees the configuration as `unknown`.
Use(() => undefined)
Use(async () => undefined)
Use(({ server }) => {
  server.onRequest(() => undefined)
})
Use(kPlugin)

// @ts-expect-error A key typed for an application's configuration is not one a controller can take
Use(kTypedPlugin)
// @ts-expect-error A plugin requiring an application configuration
Use((_context: HTTPSetupContext<AppConfig>) => undefined)
// @ts-expect-error A class is not a plugin
Use(Stamp)
// @ts-expect-error An object with register is not a plugin
Use({ register: () => undefined })
// @ts-expect-error A function taking the next function is not a plugin
Use((_context: HTTPSetupContext, _next: () => void) => undefined)
// @ts-expect-error A feature is installed with .install(...)
Use(feature)
// @ts-expect-error A plain string is not a key
Use('stamp')
// @ts-expect-error A plugin factory not called is not a plugin
Use(() => cors())
