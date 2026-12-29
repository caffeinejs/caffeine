import type { ServerAdapter } from '@caffeinejs/http'
import { kHosting } from '@caffeinejs/http/platform'

import { bunRuntime, type BunServer } from './runtime.js'
import { BunHostedServer } from './server.js'
import { resolveBunServerSettings, type BunListen, type BunServerSettings } from './settings.js'

/** The Bun adapter: what `.server(...)` takes under it, Bun's server once it runs, and what `run(options)` takes. */
export type BunAdapter = ServerAdapter<BunServerSettings, BunServer | undefined, BunListen>

/**
 * Serves the application on Bun with `Bun.serve`, listening once `run()` is called. Another runtime is refused at
 * start-up.
 *
 * @example
 * ```ts
 * createWebApplication({ adapter: bun() })
 * ```
 */
export function bun(): BunAdapter {
  return {
    [kHosting]: settings => {
      // Before anything else: a runtime that is not Bun is refused before any plugin has registered.
      const serve = bunRuntime()
      const resolved = resolveBunServerSettings(settings)

      return {
        settings: resolved.engine,
        serve: (engine, context, customize) =>
          Promise.resolve(new BunHostedServer(engine, serve, resolved, customize, context.logger)),
      }
    },
  }
}
