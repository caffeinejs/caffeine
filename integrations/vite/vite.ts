import type { HTTPPlugin, HTTPPluginConfigurer } from '@caffeinejs/http'

import { kBuild, ViteBuilder } from './builder.js'
import { builtFrontEnd } from './built.js'
import { kFrontEnd } from './front_end.js'

/** Serves the front end `caffeine()` builds: from the build in production, from Vite in development. */
export function vite<C = unknown>(configure?: HTTPPluginConfigurer<ViteBuilder, C>): HTTPPlugin<C> {
  return async context => {
    const builder = new ViteBuilder()
    configure?.(builder, context)
    const options = builder[kBuild]()

    const load = options.dev
      ? await (await import('./dev.js')).devFrontEnd(options, context)
      : await builtFrontEnd(options, context.server)

    context.server.onRequest(function vite(ctx) {
      ctx.vars.set(kFrontEnd, load)
    })
  }
}
