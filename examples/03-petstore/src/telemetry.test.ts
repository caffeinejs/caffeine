import { TestContainer } from '@caffeinejs/testing'
import { SpanKind, SpanStatusCode } from '@opentelemetry/api'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Prisma } from '../generated/prisma/client.js'
import { type PetstoreApp, buildApp } from './app.js'
import { homeModule } from './home/home.gen.mod.js'
import { ordersModule } from './orders/orders.gen.mod.js'
import { petsModule } from './pets/pets.gen.mod.js'
import { usersModule } from './users/users.gen.mod.js'
import { kPrisma } from './util/db/prisma.js'
import { sessionHeader, signInWithGithub, stubGithub } from './util/testing/github.js'

const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'

// Collects every ended span, and resolves `spans(count)` once that many requests have ended theirs, which is the last one
// of a request but for the hooks that run after its answer.
function spanLatch(): SpanProcessor & { ended: ReadableSpan[]; spans(count: number): Promise<ReadableSpan[]> } {
  const ended: ReadableSpan[] = []
  const requests = () => ended.filter(span => span.kind === SpanKind.SERVER).length
  let waiters: Array<{ count: number; resolve: (spans: ReadableSpan[]) => void }> = []

  return {
    ended,
    spans: count => {
      if (requests() >= count) {
        return Promise.resolve(ended)
      }
      const { promise, resolve } = Promise.withResolvers<ReadableSpan[]>()
      waiters.push({ count, resolve })
      return promise
    },
    onStart: () => undefined,
    onEnd: span => {
      ended.push(span)
      const ready = waiters.filter(waiter => requests() >= waiter.count)
      waiters = waiters.filter(waiter => requests() < waiter.count)
      for (const waiter of ready) {
        waiter.resolve(ended)
      }
    },
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
  }
}

function serverSpan(spans: readonly ReadableSpan[]): ReadableSpan | undefined {
  return spans.findLast(span => span.kind === SpanKind.SERVER)
}

// The names from `span` up to the span of its request.
function lineage(spans: readonly ReadableSpan[], span: ReadableSpan | undefined): string[] {
  const parent = spans.find(other => other.spanContext().spanId === span?.parentSpanContext?.spanId)
  return span === undefined ? [] : [span.name, ...lineage(spans, parent)]
}

// A reader whose export interval never fires: a test collects it when it wants to read it.
function memoryReader(): PeriodicExportingMetricReader {
  return new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
}

interface Point {
  attributes: Record<string, unknown>
  value: unknown
}

// The attributes and value of each data point of the metric `name` that `reader` holds, collected now.
async function points(reader: PeriodicExportingMetricReader, name: string): Promise<Point[]> {
  const collected = await reader.collect()
  return collected.resourceMetrics.scopeMetrics
    .flatMap(scope => scope.metrics)
    .filter(metric => metric.descriptor.name === name)
    .flatMap(metric => (metric.dataPoints as Point[]).map(({ attributes, value }) => ({ attributes, value })))
}

// The cumulative count of `http.server.request.duration` measurements `reader` holds for `route`, collected now.
async function measured(reader: PeriodicExportingMetricReader, route: string): Promise<number> {
  const durations = (await points(reader, 'http.server.request.duration')).filter(
    point => point.attributes['http.route'] === route,
  )
  return durations.reduce((sum, point) => sum + (point.value as { count: number }).count, 0)
}

// The Prisma client the application runs on. Module level, so a test sets what a query answers; `beforeEach` resets it.
const prisma = {
  pet: { findMany: vi.fn(), count: vi.fn(), findUnique: vi.fn(), groupBy: vi.fn() },
  user: { create: vi.fn() },
  order: { create: vi.fn() },
}

beforeEach(() => {
  prisma.pet.findMany.mockReset().mockResolvedValue([])
  prisma.pet.count.mockReset().mockResolvedValue(0)
  prisma.pet.findUnique.mockReset()
  prisma.pet.groupBy.mockReset()
  prisma.user.create.mockReset()
  prisma.order.create.mockReset()
})

// The application on a mock Prisma client, with telemetry on an SDK that keeps its spans and metrics in memory. Not booted.
function petstore(latch: SpanProcessor, reader: PeriodicExportingMetricReader): PetstoreApp {
  const container = new TestContainer()
    .modules(petsModule, homeModule, ordersModule, usersModule)
    .overrideWithMock(kPrisma, prisma as never)
    .build()

  return buildApp(container, {
    logger: false,
    telemetry: () => new NodeSDK({ spanProcessors: [latch], metricReaders: [reader] }),
  })
}

// The application as it runs with telemetry on, on an SDK that keeps its spans and metrics in memory.
describe('telemetry', () => {
  const latch = spanLatch()
  const reader = memoryReader()
  let app: PetstoreApp

  // How many requests have ended their span.
  const requests = (): number => latch.ended.filter(span => span.kind === SpanKind.SERVER).length

  // One request, and the spans of its trace.
  async function traced(path: string, init?: RequestInit): Promise<{ res: Response; spans: ReadableSpan[] }> {
    const before = requests()
    const res = await app.request(path, init)
    await res.arrayBuffer()
    const spans = await latch.spans(before + 1)
    const traceId = serverSpan(spans)?.spanContext().traceId
    return { res, spans: spans.filter(span => span.spanContext().traceId === traceId) }
  }

  // Signs in against a stubbed GitHub. Two requests, and the server span of each ends after its response: both are
  // waited for, so a later `traced` does not count them.
  async function signIn(): Promise<Record<string, string>> {
    stubGithub()
    try {
      const before = requests()
      const session = await signInWithGithub(app)
      await latch.spans(before + 2)
      return sessionHeader(session)
    } finally {
      vi.unstubAllGlobals()
    }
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
    const repository = spans.find(span => span.name === 'PetsRepository.list')
    expect(res.status).toBe(200)
    expect(server?.name).toBe('GET /pets')
    expect(server?.attributes['http.response.status_code']).toBe(200)
    expect(lineage(spans, repository)).toEqual(['PetsRepository.list', 'handler', 'GET /pets'])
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

    expect(await points(reader, 'http.server.request.duration')).toEqual(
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
    const requested = requests()
    const home = await app.request('/')
    await home.arrayBuffer()
    const pets = await app.request('/pets')
    await pets.arrayBuffer()

    const spans = (await latch.spans(requested + 1)).slice(before)
    const server = serverSpan(spans)
    expect(server?.name).toBe('GET /pets')
    expect(new Set(spans.map(span => span.spanContext().traceId))).toEqual(new Set([server?.spanContext().traceId]))
    expect(home.status).toBe(200)
    expect(home.headers.has('traceresponse')).toBe(false)
    expect(await measured(reader, '/')).toBe(0)
  })

  it("times each pet query, under the method's name", async () => {
    // The histogram's count for each method's calls that returned.
    async function timed(): Promise<Record<string, number>> {
      const durations = await points(reader, 'petstore.pet.query.duration')
      return Object.fromEntries(
        ['list', 'search', 'get', 'countByStatus'].map(method => {
          const found = durations.find(
            point =>
              point.attributes['code.function.name'] === `PetsRepository.${method}` &&
              point.attributes['error.type'] === undefined,
          )
          return [method, (found?.value as { count: number } | undefined)?.count ?? 0]
        }),
      )
    }
    prisma.pet.findUnique.mockResolvedValueOnce(null)
    prisma.pet.groupBy.mockResolvedValueOnce([])
    const session = await signIn()
    const before = await timed()

    await traced('/pets')
    await traced('/pets', { method: 'QUERY', headers: { 'content-type': 'application/json' }, body: '{}' })
    await traced('/pets/019b4132-70aa-764f-b315-e2803d882a24')
    await traced('/inventories', { headers: session })

    expect(await timed()).toEqual({
      list: before['list']! + 1,
      search: before['search']! + 1,
      get: before['get']! + 1,
      countByStatus: before['countByStatus']! + 1,
    })
  })

  it('counts a pet query only while it runs', async () => {
    async function active(): Promise<unknown> {
      const found = (await points(reader, 'petstore.pet.active_queries')).find(
        point => point.attributes['code.function.name'] === 'PetsRepository.list',
      )
      return found?.value
    }
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    prisma.pet.findMany.mockImplementationOnce(async () => {
      started.resolve()
      await held.promise
      return []
    })

    const pending = traced('/pets')
    try {
      await started.promise
      expect(await active()).toBe(1)
    } finally {
      held.resolve()
    }
    await pending

    expect(await active()).toBe(0)
  })

  it('counts a registration, and a failed one under its error', async () => {
    const now = new Date()
    prisma.user.create.mockResolvedValueOnce({
      id: '019b4132-70aa-764f-b315-e2803d882a25',
      username: 'octocat',
      firstName: null,
      lastName: null,
      email: 'octocat@example.com',
      phone: null,
      password: 'correct horse',
      createdAt: now,
      updatedAt: now,
    })
    prisma.user.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), { name: 'PrismaClientKnownRequestError' }),
    )
    const register = () =>
      traced('/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'octocat', email: 'octocat@example.com', password: 'correct horse' }),
      })

    const created = await register()
    await register()

    expect(created.res.status).toBe(201)
    const registrations = await points(reader, 'petstore.user.registrations')
    expect(registrations).toHaveLength(2)
    expect(registrations).toEqual(
      expect.arrayContaining([
        { attributes: { 'code.function.name': 'UsersRepository.create' }, value: 1 },
        {
          attributes: { 'code.function.name': 'UsersRepository.create', 'error.type': 'PrismaClientKnownRequestError' },
          value: 1,
        },
      ]),
    )
  })

  it('counts and traces an order, and marks the span of a refused one', async () => {
    const petId = '019b4132-70aa-764f-b315-e2803d882a24'
    const now = new Date()
    prisma.pet.findUnique.mockResolvedValueOnce({ id: petId, price: new Prisma.Decimal('100.00'), currency: 'USD' })
    prisma.pet.findUnique.mockResolvedValueOnce(null)
    prisma.order.create.mockResolvedValueOnce({
      id: '019b4132-70aa-764f-b315-e2803d882a26',
      petId,
      userId: null,
      status: 'PLACED',
      totalAmount: new Prisma.Decimal('100.00'),
      currency: 'USD',
      createdAt: now,
      updatedAt: now,
    })

    const session = await signIn()
    const place = (body: object) =>
      traced('/orders', {
        method: 'POST',
        headers: { ...session, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const placed = await place({ petId })
    const refused = await place({ petId })

    expect(placed.res.status).toBe(201)
    expect(refused.res.status).toBe(404)
    const orders = await points(reader, 'petstore.orders')
    expect(orders).toHaveLength(2)
    expect(orders).toEqual(
      expect.arrayContaining([
        {
          attributes: { 'code.function.name': 'OrdersRepository.create' },
          value: 1,
        },
        {
          attributes: {
            'code.function.name': 'OrdersRepository.create',
            'error.type': 'ErrPetNotFound',
          },
          value: 1,
        },
      ]),
    )

    const spansOf = ({ spans }: { spans: ReadableSpan[] }) => ({
      spans,
      order: spans.find(span => span.name === 'orders.place'),
    })
    for (const { spans, order } of [spansOf(placed), spansOf(refused)]) {
      expect(lineage(spans, order)).toEqual(['orders.place', 'handler', 'POST /orders'])
      expect(order?.attributes['petstore.pet.id']).toBe(petId)
    }
    expect(spansOf(placed).order?.status.code).toBe(SpanStatusCode.UNSET)
    expect(spansOf(refused).order?.status.code).toBe(SpanStatusCode.ERROR)
  })
})

// The SDK's providers stay registered with the OpenTelemetry API after it shuts down unless the application clears them.
describe('a second application in the same process', () => {
  it('exports through its own SDK once the first has closed', async () => {
    const first = { latch: spanLatch(), reader: memoryReader() }
    const a = petstore(first.latch, first.reader)
    await a.bootstrap()
    await (await a.request('/pets')).arrayBuffer()
    await first.latch.spans(1)
    await a.close()

    const second = { latch: spanLatch(), reader: memoryReader() }
    const b = petstore(second.latch, second.reader)
    try {
      await b.bootstrap()
      await (await b.request('/pets')).arrayBuffer()

      const spans = await second.latch.spans(1)
      expect(serverSpan(spans)?.name).toBe('GET /pets')
      expect(await measured(second.reader, '/pets')).toBe(1)
    } finally {
      await b.close()
    }
  })
})
