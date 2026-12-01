import { Second } from '@caffeinejs/std/duration'
import type { ContextManager } from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'

import type { Config } from './app.config.js'

// The URL of one signal under the collector's endpoint, joined with exactly one slash: `http://c:4318` and
// `http://c:4318/` both give `http://c:4318/v1/traces`, and a path the endpoint carries is kept.
function signalURL(endpoint: string, path: string): string {
  return new URL(path, endpoint.endsWith('/') ? endpoint : `${endpoint}/`).href
}

/**
 * The OpenTelemetry SDK the application runs on: traces and metrics as OTLP over HTTP, to the collector the
 * configuration names. It exports no logs.
 */
export function createTelemetrySDK(config: Config['telemetry'], contextManager: ContextManager): NodeSDK {
  return new NodeSDK({
    serviceName: config.serviceName,
    contextManager,
    traceExporter: new OTLPTraceExporter({ url: signalURL(config.endpoint, 'v1/traces') }),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: signalURL(config.endpoint, 'v1/metrics') }),
        // Every 15 s rather than the SDK's 60 s, so a dashboard's rates follow the traffic within a minute.
        exportIntervalMillis: 15 * Second,
      }),
    ],
    // Without processors of its own, the SDK builds an OTLP log exporter from the environment.
    logRecordProcessors: [],
  })
}
