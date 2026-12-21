import { context, diag, DiagLogLevel, metrics, propagation, trace, type Attributes } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { SpanKind, trace as traceBullMQ, withDetachedContext, type Telemetry } from 'bullmq'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { otel } from './otel.js'

let exporter: InMemorySpanExporter
let tracerProvider: TracerProvider
let telemetry: Telemetry

beforeEach(() => {
  exporter = new InMemorySpanExporter()
  tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
  telemetry = otel({ tracerProvider })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
})

afterEach(async () => {
  await tracerProvider.shutdown()
  context.disable()
  propagation.disable()
  trace.disable()
  metrics.disable()
  diag.disable()
})

// Ended spans, once the processor has finished exporting them.
async function endedSpans() {
  await tracerProvider.forceFlush()

  return exporter.getFinishedSpans()
}

// A real SDK pipeline, collected on demand.
function newMetrics() {
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
  const meterProvider = new MeterProvider({ readers: [reader] })
  onTestFinished(() => meterProvider.shutdown())

  return {
    meterProvider,
    /** Every exported metric, with the instrumentation scope it was exported under. */
    collected: async () => {
      const { resourceMetrics } = await reader.collect()

      return resourceMetrics.scopeMetrics.flatMap(({ scope, metrics }) => metrics.map(metric => ({ scope, metric })))
    },
    /** The value of every data point of the named metric. */
    points: async (name: string) => {
      const { resourceMetrics } = await reader.collect()

      return resourceMetrics.scopeMetrics
        .flatMap(scope => scope.metrics)
        .filter(metric => metric.descriptor.name === name)
        .flatMap(metric => metric.dataPoints as Array<{ attributes: Attributes; value: unknown }>)
        .map(point => point.value)
    },
  }
}

describe('the instrumentation it reports', () => {
  it('names its instrumentation scope @caffeinejs/bullmq, on spans and on metrics', async () => {
    const { meterProvider, collected } = newMetrics()

    await traceBullMQ(telemetry, SpanKind.INTERNAL, 'emails', 'check', 'emails', async () => undefined)
    otel({ meterProvider }).meter!.createCounter('bullmq.jobs.completed').add(1)

    const [span] = await endedSpans()
    const counter = (await collected()).filter(({ metric }) => metric.descriptor.name === 'bullmq.jobs.completed')

    expect(span!.instrumentationScope.name).toBe('@caffeinejs/bullmq')
    expect(counter.map(({ scope }) => scope.name)).toEqual(['@caffeinejs/bullmq'])
  })

  it("passes BullMQ's unit and description to each instrument", async () => {
    const { meterProvider, collected } = newMetrics()
    const { meter } = otel({ meterProvider })

    meter!.createCounter('c', { description: 'Completed jobs', unit: '1' }).add(1)
    meter!.createHistogram('h', { description: 'Job duration', unit: 'ms' }).record(5)
    meter!.createGauge('g', { description: 'Jobs in queue', unit: '1' }).record(2)

    const descriptors = (await collected()).map(({ metric }) => metric.descriptor)

    expect(descriptors).toHaveLength(3)
    expect(descriptors.find(d => d.name === 'c')).toMatchObject({ description: 'Completed jobs', unit: '1' })
    expect(descriptors.find(d => d.name === 'h')).toMatchObject({ description: 'Job duration', unit: 'ms' })
    expect(descriptors.find(d => d.name === 'g')).toMatchObject({ description: 'Jobs in queue', unit: '1' })
  })

  it('writes the attributes BullMQ sets on a span, alone or together', async () => {
    await traceBullMQ(telemetry, SpanKind.CONSUMER, 'emails', 'process', 'emails', async span => {
      span!.setAttribute('bullmq.job.id', '7')
      span!.setAttributes({ 'bullmq.job.name': 'welcome', 'bullmq.job.attempts': 2 })
    })

    const [span] = await endedSpans()

    expect(span!.attributes).toMatchObject({
      'bullmq.job.id': '7',
      'bullmq.job.name': 'welcome',
      'bullmq.job.attempts': 2,
    })
  })

  it('records the exception and the events BullMQ writes on a span, and lets the error through', async () => {
    const failure = new TypeError('bounced')

    const thrown = await traceBullMQ(telemetry, SpanKind.CONSUMER, 'emails', 'process', 'emails', async span => {
      span!.addEvent('bullmq.job.failed', { 'bullmq.job.attempts': 1 })
      throw failure
    }).catch((error: unknown) => error)

    const [span] = await endedSpans()

    expect(thrown).toBe(failure)
    expect(span!.events.map(event => event.name)).toEqual(['bullmq.job.failed', 'exception'])
    expect(span!.events.find(event => event.name === 'bullmq.job.failed')!.attributes).toEqual({
      'bullmq.job.attempts': 1,
    })
  })
})

describe('the trace context a job carries', () => {
  it("parents the consumer's span on the producer's, through the metadata a job carries", async () => {
    const metadata = await traceBullMQ(
      telemetry,
      SpanKind.PRODUCER,
      'emails',
      'add',
      'emails',
      async (_span, carried) => carried,
    )
    await traceBullMQ(telemetry, SpanKind.CONSUMER, 'emails', 'process', 'emails', async () => undefined, metadata)

    const spans = await endedSpans()
    const producer = spans.find(span => span.name === 'add emails')!
    const consumer = spans.find(span => span.name === 'process emails')!

    expect(consumer.parentSpanContext?.spanId).toBe(producer.spanContext().spanId)
    expect(consumer.spanContext().traceId).toBe(producer.spanContext().traceId)
  })

  it.each(['not json', 'null', '[]', '"text"', '{"baggage":{"length":1}}'])(
    'runs a job whose metadata cannot be read as one that carries none, rather than failing it: %s',
    async metadata => {
      if (metadata.startsWith('{"baggage"')) {
        propagation.disable()
        propagation.setGlobalPropagator(new W3CBaggagePropagator())
      }
      const warn = vi.fn()
      diag.setLogger({ error: vi.fn(), warn, info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }, DiagLogLevel.WARN)
      const sentinel = { done: true }

      const result = await tracerProvider.getTracer('test').startActiveSpan('outer', async outer => {
        try {
          return await traceBullMQ(
            telemetry,
            SpanKind.CONSUMER,
            'emails',
            'process',
            'emails',
            async () => sentinel,
            metadata,
          )
        } finally {
          outer.end()
        }
      })

      const spans = await endedSpans()
      const outer = spans.find(span => span.name === 'outer')!
      const consumer = spans.find(span => span.name === 'process emails')!

      expect(result).toBe(sentinel)
      expect(consumer.parentSpanContext?.spanId).toBe(outer.spanContext().spanId)
      expect(warn).toHaveBeenCalledTimes(1)
    },
  )

  it('does not warn when the propagator ignores a value it cannot use', async () => {
    const warn = vi.fn()
    diag.setLogger({ error: vi.fn(), warn, info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }, DiagLogLevel.WARN)
    const sentinel = { done: true }

    const result = await tracerProvider.getTracer('test').startActiveSpan('outer', async outer => {
      try {
        return await traceBullMQ(
          telemetry,
          SpanKind.CONSUMER,
          'emails',
          'process',
          'emails',
          async () => sentinel,
          '{"traceparent":"invalid"}',
        )
      } finally {
        outer.end()
      }
    })

    const spans = await endedSpans()
    const outer = spans.find(span => span.name === 'outer')!
    const consumer = spans.find(span => span.name === 'process emails')!

    expect(result).toBe(sentinel)
    expect(consumer.parentSpanContext?.spanId).toBe(outer.spanContext().spanId)
    expect(warn).toHaveBeenCalledTimes(0)
  })

  it('runs a detached callback outside the active span, so a loop starts a trace per run', async () => {
    const seen: { before?: string; inside?: unknown; after?: string } = {}

    await traceBullMQ(telemetry, SpanKind.INTERNAL, 'emails', 'check', 'emails', async () => {
      seen.before = trace.getActiveSpan()?.spanContext().spanId
      seen.inside = withDetachedContext(telemetry, () => trace.getActiveSpan())
      seen.after = trace.getActiveSpan()?.spanContext().spanId
    })

    const check = (await endedSpans()).find(span => span.name === 'check emails')!

    expect(seen.before).toBe(check.spanContext().spanId)
    expect(seen.after).toBe(check.spanContext().spanId)
    expect(seen.inside).toBeUndefined()
  })
})

describe('the providers it reads', () => {
  it('reaches a global tracer provider registered again after the first was disabled', async () => {
    const global = otel()
    const first = new InMemorySpanExporter()
    const second = new InMemorySpanExporter()
    const a = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: first })] })
    const b = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: second })] })
    onTestFinished(async () => {
      await a.shutdown()
      await b.shutdown()
    })

    trace.setGlobalTracerProvider(a)
    await traceBullMQ(global, SpanKind.INTERNAL, 'emails', 'one', 'emails', async () => undefined)
    trace.disable()
    trace.setGlobalTracerProvider(b)
    await traceBullMQ(global, SpanKind.INTERNAL, 'emails', 'two', 'emails', async () => undefined)
    await a.forceFlush()
    await b.forceFlush()

    expect(first.getFinishedSpans().map(span => span.name)).toEqual(['one emails'])
    expect(second.getFinishedSpans().map(span => span.name)).toEqual(['two emails'])
  })

  it("records BullMQ's metrics through a global meter provider registered after otel() and after a first measurement", async () => {
    const global = otel()
    const { meterProvider, points } = newMetrics()

    global.meter!.createCounter('bullmq.jobs.completed').add(1)
    metrics.setGlobalMeterProvider(meterProvider)
    global.meter!.createCounter('bullmq.jobs.completed').add(2)

    expect(await points('bullmq.jobs.completed')).toEqual([2])
  })

  it('keeps one instrument per name once a meter provider records', async () => {
    const { meterProvider, points } = newMetrics()
    const { meter } = otel({ meterProvider })

    expect(meter!.createCounter('x')).toBe(meter!.createCounter('x'))
    expect(meter!.createCounter('x')).not.toBe(meter!.createCounter('y'))
    expect(meter!.createHistogram('h')).toBe(meter!.createHistogram('h'))
    expect(meter!.createHistogram('h')).not.toBe(meter!.createHistogram('i'))
    expect(meter!.createGauge('g')).toBe(meter!.createGauge('g'))
    expect(meter!.createGauge('g')).not.toBe(meter!.createGauge('f'))

    meter!.createCounter('x').add(1)
    meter!.createCounter('y').add(2)
    meter!.createHistogram('h').record(3)
    meter!.createGauge('g').record(4)

    expect(await points('x')).toEqual([1])
    expect(await points('y')).toEqual([2])
    expect(await points('h')).toEqual([expect.objectContaining({ sum: 3 })])
    expect(await points('g')).toEqual([4])
  })
})
