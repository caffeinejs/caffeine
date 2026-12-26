import { context, metrics, propagation, trace, type Attributes } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from '@opentelemetry/sdk-metrics'
import { TracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace'

export interface TelemetryHarness {
  readonly tracerProvider: TracerProvider
  readonly meterProvider: MeterProvider
  /** Every span ended so far, in the order they ended. */
  readonly ended: readonly ReadableSpan[]
  /** Every span ended so far that was set aside, in the order they ended. */
  readonly aside: readonly ReadableSpan[]
  /** Resolves with {@link ended} once at least `count` spans have ended. */
  spans(count: number): Promise<readonly ReadableSpan[]>
  /** The data points of one metric, collected now. */
  points(name: string): Promise<Array<{ attributes: Attributes; value: unknown }>>
  /** What each metric of that name was created with, collected now: more than one when their units differ. */
  descriptors(name: string): Promise<Array<MetricData['descriptor']>>
  /** Registers a context manager, the one the SDK uses by default, and a W3C trace-context propagator with the OpenTelemetry API. */
  register(): void
  /** Shuts both providers down and clears every OpenTelemetry global, whoever registered it. */
  close(): Promise<void>
}

interface Waiter {
  readonly count: number
  readonly resolve: (spans: readonly ReadableSpan[]) => void
}

// Real SDK providers over in-memory sinks: spans are latched as they end, metrics collected on demand. Those `setAside`
// picks are kept apart, for a suite that is not about them.
export function telemetryHarness(setAside: (span: ReadableSpan) => boolean = () => false): TelemetryHarness {
  const ended: ReadableSpan[] = []
  const aside: ReadableSpan[] = []
  let waiters: Waiter[] = []

  const latch: SpanProcessor = {
    onStart: () => undefined,
    onEnd: span => {
      if (setAside(span)) {
        aside.push(span)
        return
      }
      ended.push(span)
      const ready = waiters.filter(waiter => ended.length >= waiter.count)
      waiters = waiters.filter(waiter => ended.length < waiter.count)
      for (const waiter of ready) {
        waiter.resolve(ended)
      }
    },
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
  }

  const tracerProvider = new TracerProvider({ spanProcessors: [latch] })
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
  const meterProvider = new MeterProvider({ readers: [reader] })

  const all = async (): Promise<MetricData[]> =>
    (await reader.collect()).resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)

  return {
    tracerProvider,
    meterProvider,
    ended,
    aside,
    spans: count => {
      if (ended.length >= count) {
        return Promise.resolve(ended)
      }
      const { promise, resolve } = Promise.withResolvers<readonly ReadableSpan[]>()
      waiters.push({ count, resolve })
      return promise
    },
    points: async name =>
      (await all())
        .filter(metric => metric.descriptor.name === name)
        .flatMap(metric => metric.dataPoints as Array<{ attributes: Attributes; value: unknown }>),
    descriptors: async name =>
      (await all()).map(metric => metric.descriptor).filter(descriptor => descriptor.name === name),
    register: () => {
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
      propagation.setGlobalPropagator(new W3CTraceContextPropagator())
    },
    close: async () => {
      await tracerProvider.shutdown()
      await meterProvider.shutdown()
      context.disable()
      propagation.disable()
      trace.disable()
      metrics.disable()
    },
  }
}
