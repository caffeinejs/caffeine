import { TestContainer } from '@caffeinejs/testing'
import { SpanKind } from '@opentelemetry/api'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
  type MetricData,
} from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { type PetstoreApp, buildApp } from './app.js'
import { homeModule } from './home/home.gen.mod.js'
import { petsModule } from './pets/pets.gen.mod.js'
import { kPrisma } from './util/db/prisma.js'

const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'

// Collects every ended span, and resolves `spans(count)` once that many have ended.
function spanLatch(): SpanProcessor & { ended: ReadableSpan[]; spans(count: number): Promise<ReadableSpan[]> } {
  const ended: ReadableSpan[] = []
  let waiters: Array<{ count: number; resolve: (spans: ReadableSpan[]) => void }> = []

  return {
    ended,
    spans: count => {
      if (ended.length >= count) {
        return Promise.resolve(ended)
      }
      const { promise, resolve } = Promise.withResolvers<ReadableSpan[]>()
      waiters.push({ count, resolve })
      return promise
    },
    onStart: () => undefined,
    onEnd: span => {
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
}

function serverSpan(spans: readonly ReadableSpan[]): ReadableSpan | undefined {
  return spans.find(span => span.kind === SpanKind.SERVER)
}

// A reader whose export interval never fires: a test collects it when it wants to read it.
function memoryReader(): PeriodicExportingMetricReader {
  return new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
}

// The cumulative count of `http.server.request.duration` measurements `reader` holds for `route`, collected now.
async function measured(reader: PeriodicExportingMetricReader, route: string): Promise<number> {
  const collected = await reader.collect()
  const points = collected.resourceMetrics.scopeMetrics
    .flatMap(scope => scope.metrics)
    .filter((metric: MetricData) => metric.descriptor.name === 'http.server.request.duration')
    .flatMap(metric => metric.dataPoints as Array<{ attributes: Record<string, unknown>; value: unknown }>)
    .filter(point => point.attributes['http.route'] === route)
  return points.reduce((sum, point) => sum + (point.value as { count: number }).count, 0)
}

// The application on a mock repository, with telemetry on an SDK that keeps its spans and metrics in memory. Not booted.
function petstore(latch: SpanProcessor, reader: PeriodicExportingMetricReader): PetstoreApp {
  const container = new TestContainer()
    .modules(petsModule, homeModule)
    .overrideWithMock(kPrisma, { pet: { findMany: async () => [], count: async () => 0 } } as never)
    .build()

  return buildApp(container, {
    logger: false,
    telemetry: contextManager => new NodeSDK({ contextManager, spanProcessors: [latch], metricReaders: [reader] }),
  })
}

// The application as it runs with telemetry on, on an SDK that keeps its spans and metrics in memory.
describe('telemetry', () => {
  const latch = spanLatch()
  const reader = memoryReader()
  let app: PetstoreApp

  // One request, and the spans it ended: its server span and the repository's.
  async function traced(path: string, init?: RequestInit): Promise<{ res: Response; spans: ReadableSpan[] }> {
    const before = latch.ended.length
    const res = await app.request(path, init)
    await res.arrayBuffer()
    const spans = (await latch.spans(before + 2)).slice(before)
    return { res, spans }
  }

  beforeAll(async () => {
    app = petstore(latch, reader)
    await app.bootstrap()
  })

  afterAll(async () => {
    await app.close()
  })

  it('traces a request and the repository call inside it as one trace', async () => {
    const { res, spans } = await traced('/pets')

    const server = serverSpan(spans)
    const repository = spans.find(span => span.kind !== SpanKind.SERVER)
    expect(res.status).toBe(200)
    expect(server?.name).toBe('GET /pets')
    expect(server?.attributes['http.response.status_code']).toBe(200)
    expect(repository?.name).toBe('PetsRepository.list')
    expect(repository?.spanContext().traceId).toBe(server?.spanContext().traceId)
    expect(repository?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId)
  })

  it("continues the caller's trace and sends it back", async () => {
    const { res, spans } = await traced('/pets', { headers: { traceparent: TRACEPARENT } })

    const sc = serverSpan(spans)?.spanContext()
    expect(sc?.traceId).toBe('0af7651916cd43dd8448eb211c80319c')
    expect(res.headers.get('traceresponse')).toBe(`00-${sc?.traceId}-${sc?.spanId}-01`)
  })

  it('measures the request', async () => {
    const before = await measured(reader, '/pets')

    await traced('/pets')

    const collected = await reader.collect()
    const points = collected.resourceMetrics.scopeMetrics
      .flatMap(scope => scope.metrics)
      .filter((metric: MetricData) => metric.descriptor.name === 'http.server.request.duration')
      .flatMap(metric => metric.dataPoints as Array<{ attributes: Record<string, unknown> }>)
    expect(points).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributes: expect.objectContaining({
            'http.request.method': 'GET',
            'http.route': '/pets',
            'http.response.status_code': 200,
          }),
        }),
      ]),
    )
    expect(await measured(reader, '/pets')).toBe(before + 1)
  })

  it('records nothing for the home page, which turned telemetry off', async () => {
    // Taken before the home page, so a span it ended would be among the ones read below.
    const before = latch.ended.length
    const home = await app.request('/')
    await home.arrayBuffer()
    const pets = await app.request('/pets')
    await pets.arrayBuffer()

    const spans = (await latch.spans(before + 2)).slice(before)
    expect(spans.map(span => span.name)).toEqual(['PetsRepository.list', 'GET /pets'])
    expect(home.status).toBe(200)
    expect(home.headers.has('traceresponse')).toBe(false)
    expect(await measured(reader, '/')).toBe(0)
  })
})

// The SDK's providers stay registered with the OpenTelemetry API after it shuts down unless the application clears them.
describe('a second application in the same process', () => {
  it('exports through its own SDK once the first has closed', async () => {
    const first = { latch: spanLatch(), reader: memoryReader() }
    const a = petstore(first.latch, first.reader)
    await a.bootstrap()
    await (await a.request('/pets')).arrayBuffer()
    await first.latch.spans(2)
    await a.close()

    const second = { latch: spanLatch(), reader: memoryReader() }
    const b = petstore(second.latch, second.reader)
    try {
      await b.bootstrap()
      await (await b.request('/pets')).arrayBuffer()

      const spans = await second.latch.spans(2)
      expect(serverSpan(spans)?.name).toBe('GET /pets')
      expect(await measured(second.reader, '/pets')).toBe(1)
    } finally {
      await b.close()
    }
  })
})
