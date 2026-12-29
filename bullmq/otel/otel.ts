import {
  context,
  createNoopMeter,
  diag,
  metrics,
  propagation,
  ROOT_CONTEXT,
  trace,
  type Context,
  type Meter as OTelMeter,
  type MeterProvider,
  type Span as OTelSpan,
  type SpanKind as OTelSpanKind,
  type TracerProvider,
} from '@opentelemetry/api'
import type { Counter, Gauge, Histogram, MetricOptions, Span, Telemetry } from 'bullmq'

const SCOPE = '@caffeinejs/bullmq'

export interface BullMQInstrumentationOptions {
  /** Defaults to the provider registered with the OpenTelemetry API. */
  tracerProvider?: TracerProvider
  /** Defaults to the provider registered with the OpenTelemetry API. */
  meterProvider?: MeterProvider
}

/**
 * BullMQ's `Telemetry` over the OpenTelemetry API, for the builder's `.telemetry(...)`. A trace continues from the code
 * that adds a job into its worker only when the SDK registers a context manager and a propagator, as `NodeSDK` does.
 */
export function otel(instrumentation: BullMQInstrumentationOptions = {}): Telemetry<Context> {
  // One instrument is kept per name, and only one made on a real meter: a no-op one would stay no-op for good.
  const instrument = <T>(kept: Map<string, T>, name: string, create: (meter: OTelMeter) => T): T => {
    const own = kept.get(name)
    if (own !== undefined) {
      return own
    }
    const meter = (instrumentation.meterProvider ?? metrics.getMeterProvider()).getMeter(SCOPE)
    const made = create(meter)
    if (meter !== createNoopMeter()) {
      kept.set(name, made)
    }
    return made
  }
  const counters = new Map<string, Counter>()
  const histograms = new Map<string, Histogram>()
  const gauges = new Map<string, Gauge>()

  return {
    tracer: {
      startSpan: (name, spanOptions, ctx) =>
        spanOf(
          (instrumentation.tracerProvider ?? trace.getTracerProvider())
            .getTracer(SCOPE)
            // BullMQ's SpanKind mirrors OpenTelemetry's, value for value.
            .startSpan(name, spanOptions && { kind: spanOptions.kind as number as OTelSpanKind }, ctx),
        ),
    },
    contextManager: {
      with: (ctx, fn) => context.with(ctx, fn),
      active: () => context.active(),
      root: () => ROOT_CONTEXT,
      getMetadata: ctx => {
        const carrier: Record<string, string> = {}
        propagation.inject(ctx, carrier)
        return JSON.stringify(carrier)
      },
      fromMetadata: (active, metadata) => {
        try {
          const carrier: unknown = JSON.parse(metadata)
          if (typeof carrier === 'object' && carrier !== null && !Array.isArray(carrier)) {
            return propagation.extract(active, carrier)
          }
        } catch {
          // Reported below, with the metadata that is not a JSON object.
        }
        diag.warn(
          '@caffeinejs/bullmq cannot read the trace context of a job: its telemetry metadata is not a JSON object, or a propagator threw on it',
        )

        return active
      },
    },
    meter: {
      createCounter: (name: string, options?: MetricOptions) =>
        instrument(counters, name, meter => meter.createCounter(name, options)),
      createHistogram: (name: string, options?: MetricOptions) =>
        instrument(histograms, name, meter => meter.createHistogram(name, options)),
      createGauge: (name: string, options?: MetricOptions) =>
        instrument(gauges, name, meter => meter.createGauge(name, options)),
    },
  }
}

function spanOf(span: OTelSpan): Span<Context> {
  return {
    setSpanOnContext: ctx => trace.setSpan(ctx, span),
    setAttribute: (key, value) => span.setAttribute(key, value),
    setAttributes: attributes => span.setAttributes(attributes),
    addEvent: (name, attributes) => span.addEvent(name, attributes),
    recordException: (exception, time) => span.recordException(exception, time),
    end: () => span.end(),
  }
}
