import { Millisecond, Second } from '@caffeinejs/std/duration'
import type { ContextManager } from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace'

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
    // One trace in a hundred, unless the caller's trace says otherwise: at 1000 auctions a second, exporting every span
    // would cost more than the auctions.
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(0.01) }),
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
        // Rather than the SDK's 60 s: what is in flight is read at each export. Not a whole second: traffic that comes in a
        // burst each second would be read at the same part of it every time, such as the pause after the burst. Reads
        // 0.9 s apart fall on ten parts of a second in turn, so their average over 10 s is right for such traffic too.
        exportIntervalMillis: 900 * Millisecond,
      }),
    ],
    // Without processors of its own, the SDK builds an OTLP log exporter from the environment.
    logRecordProcessors: [],
  })
}
