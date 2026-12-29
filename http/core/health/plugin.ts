import { ApplicationHealth, type ProbeOptions, type ProbeResult } from '@caffeinejs/application/health'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer } from '../../plugin.js'
import { routeURL } from '../routing/paths.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { ErrHealthConfiguration } from './errors.js'
import type { HealthOptions } from './options.js'
import { renderProbe, type ProbeQuery } from './probes.js'
import { HealthProbesBuilder } from './probes_builder.js'

const PROBE: unique symbol = Symbol('caffeine.http.health-probe')

declare module '../routing/options.js' {
  interface RouteOptions {
    /** Set by `healthProbes()` on its own routes, so a guard can tell a probe by it. */
    healthProbe?: typeof PROBE
  }
}

interface ProbeRequestQuery {
  verbose?: string | string[]
  exclude?: string | string[]
}

/**
 * Mounts the liveness, readiness and startup probes, open to anonymous callers: `.use(healthProbes())`. The
 * application's global guards run on them, so a guard that refuses an anonymous caller refuses the probes.
 *
 * @throws ErrHealthConfiguration at start-up when another route is registered at a probe path.
 */
export function healthProbes<C = unknown>(configure?: HTTPPluginConfigurer<HealthProbesBuilder, C>): HTTPPlugin<C> {
  return context => {
    const builder = new HealthProbesBuilder()
    configure?.(builder, context)

    return probesPlugin(builder.resolve())(context)
  }
}

function probesPlugin(options: HealthOptions): HTTPPlugin {
  return context => {
    if (!options.enabled) {
      return
    }

    const health = context.container.get(ApplicationHealth)
    const { live, ready, startup } = options.paths
    // Where the probes serve: under the scope's path, as what it mounts nests there, joined as a route's path is.
    const prefix = context.server.prefix
    const taken = new Set([live, ready, startup].map(path => routeURL(undefined, prefix, path)))

    context.server.onRoute(route => {
      if (!taken.has(route.url) || route.options.healthProbe === PROBE) {
        return
      }

      throw new ErrHealthConfiguration(
        errMessage(`Cannot mount health probes: a route is already registered at "${route.url}"`)
          .solutions('Move the probe with healthProbes(p => p.paths({ ... }))', 'Change the conflicting route path')
          .reference('@caffeinejs/http', ErrHealthConfiguration)
          .build(),
      )
    })

    context.server.mount(
      new Router()
        .detail({ internal: true })
        .config(...options.routeOptions, { healthProbe: PROBE })
        .authorize({ allowAnonymous: true })
        .get(live)
        .handler(probe('livez', options, p => health.liveness(p)))
        .get(ready)
        .handler(probe('readyz', options, p => health.readiness(p)))
        .get(startup)
        .handler(probe('startupz', options, p => health.startup(p))),
    )
  }
}

function probe(
  name: string,
  options: HealthOptions,
  evaluate: (probe: ProbeOptions) => Promise<ProbeResult>,
): (ctx: IContext) => Promise<string> {
  return async ctx => {
    const query = probeQuery(ctx.req.query() as ProbeRequestQuery)

    // An unhonoured `exclude` only ever makes the check stricter, which is the safe direction to fail in. Rejecting
    // the request instead would let a caller's query string take the pod out of the routing table.
    const result = await evaluate({ exclude: options.exclude ? query.exclude : undefined })
    const response = renderProbe(name, result, options.verbose && query.verbose === true)

    ctx.status(response.status).headers(response.headers)
    return response.body
  }
}

// `?verbose` counts as true when present at all, with or without a value, matching kube-apiserver. `?exclude`
// accepts both repetition and a comma-separated list.
function probeQuery(query: ProbeRequestQuery): ProbeQuery {
  const exclude =
    query.exclude === undefined
      ? undefined
      : ([] as string[])
          .concat(query.exclude)
          .flatMap(value => value.split(','))
          .map(value => value.trim())
          .filter(Boolean)

  return {
    verbose: query.verbose !== undefined && query.verbose !== 'false',
    exclude,
  }
}
