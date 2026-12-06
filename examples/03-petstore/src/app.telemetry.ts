import { Second } from '@caffeinejs/std/duration'
import type { ContextManager } from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace'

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
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: signalURL(config.endpoint, 'v1/traces') }),
        // Rather than the SDK's 5 s, so a trace shows soon after its request.
        scheduledDelayMillis: 1 * Second,
      }),
    ],
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: signalURL(config.endpoint, 'v1/metrics') }),
        // Rather than the SDK's 60 s: what is in flight is read at each export, so the dashboard sees only the queries
        // running at that moment.
        exportIntervalMillis: 1 * Second,
      }),
    ],
    // Without processors of its own, the SDK builds an OTLP log exporter from the environment.
    logRecordProcessors: [],
  })
}
