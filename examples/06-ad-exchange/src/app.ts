import type { ConfigDefinition } from '@caffeinejs/application/config'
import type { Logger } from '@caffeinejs/application/logger'
import type { Container } from '@caffeinejs/di'
import { healthProbes, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { O11y, type TelemetrySDK } from '@caffeinejs/o11y'
import { o11y } from '@caffeinejs/o11y/http'
import { Resilience } from '@caffeinejs/resilience/aop'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import type { ContextManager } from '@opentelemetry/api'

import { type Config, configuration, WIN_NOTICE } from './app.config.js'
import { createLogger } from './app.log.js'
import { createTelemetrySDK } from './app.telemetry.js'
import { AUCTION_BUCKETS } from './auction/auctioneer.js'
import { retryWinNotice } from './wins/win.notifier.js'

export interface BuildAppOptions {
  /** The application logger, or `false` for a silent one. Tests pass `false`. */
  logger?: Logger | false
  /** The configuration to start with. Tests add a source of their own, which lists the fake DSPs they start. */
  config?: ConfigDefinition<Config>
  /** The SDK to run on instead of the configured one. Tests pass one that exports in memory. */
  telemetry?: (contextManager: ContextManager) => TelemetrySDK
}

/**
 * Builds the web application from a given container: it never creates one, so tests can pass their own.
 *
 * Every DSP is a resilience preset named after its id. The code says which policies a DSP has; the options come from
 * `resilience` in the configuration, its `defaults` for every DSP and its `presets` for one.
 */
export function buildApp(container: Container, options: BuildAppOptions = {}) {
  return (
    createWebApplication({
      adapter: node(),
      container,
      config: options.config ?? configuration,
      logger: options.logger ?? createLogger(),
    })
      .server(({ config }) => ({ listen: config.server }))
      .logger((b, { config }) => b.level(config.log.level))
      // The drain delay covers the routing-table lag while requests keep being served; tests need none.
      .shutdown(s => {
        if (process.env.VITEST !== undefined) {
          s.drainDelay(0).shutdownTimeout(200 * Millisecond)
        } else {
          s.drainDelay(5 * Second)
        }
      })
      // First among the features: what is installed after it can still record while it closes.
      .install(
        O11y((o, { config }) => {
          if (options.telemetry !== undefined) {
            o.sdk(options.telemetry(o.contextManager)).manageLifecycle()
          } else if (config.telemetry.enabled) {
            o.sdk(createTelemetrySDK(config.telemetry, o.contextManager)).manageLifecycle()
          }
        }),
      )
      .install(
        Resilience((r, { config }) => {
          r.config(config.resilience)
            // Every breaker on /readyz. None is critical: one DSP down is a missing bid, not an exchange that
            // cannot serve, and pulling the exchange out of the load balancer would lose every auction.
            .health()
          for (const dsp of config.dsps) {
            r.preset(dsp.id, p => {
              p.circuitBreaker().timeLimiter().bulkhead()
              if (dsp.qps !== undefined) {
                p.rateLimiter({ limitForPeriod: dsp.qps })
              }
            })
          }
          // The retry's other options come from the configuration; which errors to retry is code.
          r.preset(WIN_NOTICE, p => p.retry({ retryOn: retryWinNotice }))
        }),
      )
      // One span and one duration per request. Both follow the configuration.
      .use(
        o11y((o, { config }) => {
          const enabled = options.telemetry !== undefined || config.telemetry.enabled
          o.tracing(enabled).metrics(enabled).durationBuckets(AUCTION_BUCKETS)
        }),
      )
      // Kubernetes probes: /livez, /readyz, /startupz.
      .use(healthProbes())
  )
}

/** The application's type, routes included. */
export type AdExchangeApp = ReturnType<typeof buildApp>
