import { channel, tracingChannel } from 'node:diagnostics_channel'
import { inspect } from 'node:util'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import {
  context,
  diag,
  metrics,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from '@opentelemetry/sdk-metrics'
import { TracerProvider as SDKTracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import type { KafkaContext } from '../../consumer/context.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import {
  KAFKA_CHANNELS,
  type KafkaFailure,
  type KafkaHandleContext,
  type KafkaLagMessage,
  type KafkaSendContext,
} from '../../observability/observability.js'
import { retryTopics } from '../../retry/retry.js'
import { KafkaTemplate } from '../../template.js'
import { instrumentKafka, type KafkaInstrumentationOptions } from '../otel.js'

class ErrListener extends Error {
  override name = 'ErrListener'
}
class ErrSink extends Error {
  override name = 'ErrSink'
}

// The `record` and `records` of an event about a record with no headers.
function bareRecord(): { record: KafkaMessage; records: readonly KafkaMessage[] } {
  const record = { headers: new Map() } as unknown as KafkaMessage
  return { record, records: [record] }
}

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]

// --- handlers (module scope; each test resets the state it uses) -----------------------------------------------

let thrown: Error[] = []
let otStarted = deferred<void>()
let otHeld: Promise<void> = Promise.resolve()

@KafkaHandler()
@Profile('ot-basic')
class BasicConsumer {
  @KafkaListener({ topic: 'ot-t', groupId: 'ot-g' })
  async on(): Promise<void> {
    otStarted.resolve()
    await otHeld
  }
}

@KafkaHandler<[KafkaTemplate]>({ dependencies: [KafkaTemplate] })
@Profile('ot-children')
class ChildrenConsumer {
  readonly #template: KafkaTemplate

  constructor(template: KafkaTemplate) {
    this.#template = template
  }

  @KafkaListener({ topic: 'ot-c', groupId: 'ot-cg' })
  @KafkaParams(k => [k.context()])
  async on(ctx: KafkaContext): Promise<void> {
    trace.getTracer('x').startSpan('inner').end()
    await ctx.send('ot-out-a', 1)
    await this.#template.send('ot-out-b', 2)
  }
}

@KafkaHandler()
@Profile('ot-retry')
class RetryConsumer {
  @KafkaListener({ topic: 'ot-r', groupId: 'ot-rg' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  @KafkaParams(k => [k.context()])
  on(ctx: KafkaContext): void {
    if (ctx.attempt === 1) {
      throw new ErrListener('first attempt fails')
    }
  }
}

// Always fails, quoting the record's value in its message, with a cause.
@KafkaHandler()
@Profile('ot-fail')
class FailingConsumer {
  @KafkaListener({ topic: 'ot-f', groupId: 'ot-fg' })
  on(message: KafkaMessage): void {
    const error = new ErrListener(`cannot handle ${String(message.value)}`, { cause: new Error('root cause') })
    thrown.push(error)
    throw error
  }
}

@KafkaHandler()
@Profile('ot-batch')
class BatchConsumer {
  @KafkaListener({ topic: 'ot-b', groupId: 'ot-bg', batch: 3 })
  on(): void {}
}

// --- harness ---------------------------------------------------------------------------------------------------

let ended: ReadableSpan[] = []
let waiters: Array<{ count: number; resolve: () => void }> = []
let tracerProvider: SDKTracerProvider
let meterProvider: MeterProvider
let reader: PeriodicExportingMetricReader
let stops: Array<() => void> = []
let apps: Array<{ close(): Promise<void> }> = []

// Resolves with every span ended so far once at least `count` have ended.
function spans(count: number): Promise<readonly ReadableSpan[]> {
  if (ended.length >= count) {
    return Promise.resolve(ended)
  }
  const { promise, resolve } = Promise.withResolvers<void>()
  waiters.push({ count, resolve })
  return promise.then(() => ended)
}

async function all(): Promise<MetricData[]> {
  return (await reader.collect()).resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
}

async function points(name: string): Promise<Array<{ attributes: Attributes; value: unknown }>> {
  return (await all())
    .filter(metric => metric.descriptor.name === name)
    .flatMap(metric => metric.dataPoints as Array<{ attributes: Attributes; value: unknown }>)
}

beforeEach(() => {
  ended = []
  waiters = []
  thrown = []
  otStarted = deferred()
  otHeld = Promise.resolve()
  const latch: SpanProcessor = {
    onStart: () => undefined,
    onEnd: span => {
      ended.push(span)
      const ready = waiters.filter(waiter => ended.length >= waiter.count)
      waiters = waiters.filter(waiter => ended.length < waiter.count)
      for (const waiter of ready) {
        waiter.resolve()
      }
    },
    forceFlush: async () => undefined,
    shutdown: async () => undefined,
  }
  tracerProvider = new SDKTracerProvider({ spanProcessors: [latch] })
  reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
  meterProvider = new MeterProvider({ readers: [reader] })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  trace.setGlobalTracerProvider(tracerProvider)
})

afterEach(async () => {
  vi.useRealTimers()
  for (const stop of stops.splice(0)) {
    stop()
  }
  for (const app of apps.splice(0)) {
    await app.close()
  }
  stops = []
  apps = []
  vi.restoreAllMocks()
  await tracerProvider.shutdown()
  await meterProvider.shutdown()
  context.disable()
  propagation.disable()
  trace.disable()
  metrics.disable()
})

function instrument(options: KafkaInstrumentationOptions = {}): () => void {
  const stop = instrumentKafka({ meterProvider, ...options })
  stops.push(stop)
  return stop
}

async function boot(
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  options?: FakeBrokerOptions,
) {
  const broker = new FakeBroker(options)
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  apps.push(app)
  await app.run()
  return { broker, template: app.container.get<KafkaTemplate>(KafkaTemplate) }
}

const named = (all: readonly ReadableSpan[], name: string): ReadableSpan[] => all.filter(span => span.name === name)

function one(all: readonly ReadableSpan[], name: string): ReadableSpan {
  const found = named(all, name)
  expect(found).toHaveLength(1)
  return found[0]!
}

const parentOf = (span: ReadableSpan): string | undefined => span.parentSpanContext?.spanId

// --- tests -----------------------------------------------------------------------------------------------------

describe('instrumentKafka', () => {
  describe('a batch listener', () => {
    const TRACE = '0af7651916cd43dd8448eb211c80319c'
    const traceparent = (spanID: string): Record<string, string> => ({ traceparent: `00-${TRACE}-${spanID}-01` })

    // Boots with the records already in the topic, so the batch size alone decides what each call receives.
    async function backlog(headers: Array<Record<string, string> | undefined>): Promise<void> {
      const broker = new FakeBroker()
      for (const [value, own] of headers.entries()) {
        broker.produce({ topic: 'ot-b', value, headers: own })
      }
      const app = createApplication({ profiles: ['ot-batch'] }).install(
        KafkaWithClients(broker.clients(), k => k.brokers('b')),
      )
      apps.push(app)
      await app.run()
    }

    it('records one process span for a batch, linked to the send span of every record that carries one', async () => {
      instrument()
      await backlog([traceparent('00000000000000a1'), undefined, traceparent('00000000000000a3')])

      const process = one(await spans(1), 'process ot-b')

      expect(process.links.map(link => link.context.spanId)).toEqual(['00000000000000a1', '00000000000000a3'])
      expect(parentOf(process)).toBeUndefined()
      expect(process.attributes).toStrictEqual({
        'messaging.system': 'kafka',
        'messaging.operation.type': 'process',
        'messaging.operation.name': 'process',
        'messaging.destination.name': 'ot-b',
        'messaging.consumer.group.name': 'ot-bg',
        'messaging.destination.partition.id': '0',
        'messaging.batch.message_count': 3,
      })
      expect((await points('messaging.client.consumed.messages')).map(point => point.value)).toEqual([3])
    })

    it('starts the span of the next batch in no other batch, and keeps the parent of a batch of one', async () => {
      instrument()
      await backlog([...Array.from({ length: 6 }, () => undefined), traceparent('00000000000000a7')])

      const all = named(await spans(3), 'process ot-b')

      expect(all.map(span => span.attributes['messaging.batch.message_count'])).toEqual([3, 3, undefined])
      expect(all.map(parentOf)).toEqual([undefined, undefined, '00000000000000a7'])
      expect(new Set(all.map(span => span.spanContext().traceId)).size).toBe(3)
    })
  })

  it('records a send span and a process span that is its child through the record headers', async () => {
    instrument()
    const { broker, template } = await boot('ot-basic')

    await template.send('ot-t', 'v')
    await broker.committedOn('ot-t', 1)
    const done = await spans(2)

    const send = one(done, 'send ot-t')
    const process = one(done, 'process ot-t')
    expect(send.kind).toBe(SpanKind.PRODUCER)
    expect(send.attributes).toStrictEqual({
      'messaging.system': 'kafka',
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'send',
      'messaging.destination.name': 'ot-t',
    })
    expect(send.status.code).toBe(SpanStatusCode.UNSET)
    expect(process.kind).toBe(SpanKind.CONSUMER)
    expect(process.attributes).toStrictEqual({
      'messaging.system': 'kafka',
      'messaging.operation.type': 'process',
      'messaging.operation.name': 'process',
      'messaging.destination.name': 'ot-t',
      'messaging.consumer.group.name': 'ot-g',
      'messaging.destination.partition.id': '0',
      'messaging.kafka.offset': 0,
    })
    expect(parentOf(process)).toBe(send.spanContext().spanId)
    expect(process.spanContext().traceId).toBe(send.spanContext().traceId)
    expect(process.links.map(link => link.context.spanId)).toEqual([send.spanContext().spanId])
    expect(broker.sent[0]!.headers instanceof Map && broker.sent[0]!.headers.has('traceparent')).toBe(true)
  })

  it('names a send of several topics send, with the record count', async () => {
    instrument()
    const { template } = await boot('ot-basic')

    await template.sendBatch([
      { topic: 'ot-x', value: 1 },
      { topic: 'ot-y', value: 2 },
    ])
    const done = await spans(1)

    expect(one(done, 'send').attributes).toStrictEqual({
      'messaging.system': 'kafka',
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'send',
      'messaging.batch.message_count': 2,
    })
  })

  it('makes the process span active for the listener: its spans and sends are children of it', async () => {
    instrument()
    const { broker } = await boot('ot-children')

    broker.produce({ topic: 'ot-c', value: 'c1' })
    await broker.committedOn('ot-c', 1)
    const done = await spans(4)

    const process = one(done, 'process ot-c')
    const id = process.spanContext().spanId
    expect(parentOf(process)).toBe(undefined)
    expect(parentOf(one(done, 'inner'))).toBe(id)
    expect(parentOf(one(done, 'send ot-out-a'))).toBe(id)
    expect(parentOf(one(done, 'send ot-out-b'))).toBe(id)
  })

  it('chains a retry: process, the forward send, then the process of the retry record', async () => {
    instrument()
    const { broker } = await boot('ot-retry')

    broker.produce({ topic: 'ot-r', value: 'r1' })
    await broker.committedOn('ot-r-ot-rg-retry-0', 1)
    const done = await spans(3)

    const first = one(done, 'process ot-r')
    const forward = one(done, 'send ot-r-ot-rg-retry-0')
    const retried = one(done, 'process ot-r-ot-rg-retry-0')
    expect(parentOf(forward)).toBe(first.spanContext().spanId)
    expect(parentOf(retried)).toBe(forward.spanContext().spanId)
    expect(first.events.map(event => [event.name, event.attributes?.['kafka.failure.stage']])).toEqual([
      ['exception', undefined],
      ['kafka.failure', 'retry'],
    ])
    // A retry is not the record's failure.
    expect(first.status.code).toBe(SpanStatusCode.UNSET)
  })

  it('puts a failure event and ERROR on the process span, with the message but no stack by default', async () => {
    instrument()
    const { broker } = await boot('ot-fail')

    broker.produce({ topic: 'ot-f', value: 'f1' })
    await broker.committedOn('ot-f', 1)
    const process = one(await spans(1), 'process ot-f')

    const error = thrown[0]!
    expect(process.status).toStrictEqual({ code: SpanStatusCode.ERROR, message: error.message })
    expect(process.attributes['error.type']).toBe('ErrListener')
    const failure = process.events.find(event => event.name === 'kafka.failure')
    expect(failure?.attributes).toStrictEqual({
      'kafka.failure.stage': 'recover',
      'kafka.failure.attempt': 1,
      'error.type': 'ErrListener',
    })
    const exceptions = process.events.filter(event => event.name === 'exception')
    expect(exceptions).toHaveLength(1)
    expect(exceptions[0]!.attributes).toStrictEqual({
      'exception.type': 'ErrListener',
      'exception.message': error.message,
    })
  })

  it('keeps the error message out of the span under errorDetail minimal', async () => {
    const marker = 'marker-5c1d'
    instrument({ errorDetail: 'minimal' })
    const { broker } = await boot('ot-fail')

    broker.produce({ topic: 'ot-f', value: marker })
    await broker.committedOn('ot-f', 1)
    const process = one(await spans(1), 'process ot-f')

    expect(thrown[0]!.message).toContain(marker)
    expect(process.events.map(event => event.name)).toEqual(['kafka.failure'])
    expect(process.status).toStrictEqual({ code: SpanStatusCode.ERROR, message: 'ErrListener' })
    expect(inspect([process.events, process.status, process.attributes], { depth: Infinity })).not.toContain(marker)
  })

  it('keeps the error message out of the span when errorDetail is not a level, as under minimal', async () => {
    const marker = 'marker-8a0e'
    instrument({ errorDetail: 'minmal' as never })
    const { broker } = await boot('ot-fail')

    broker.produce({ topic: 'ot-f', value: marker })
    await broker.committedOn('ot-f', 1)
    const process = one(await spans(1), 'process ot-f')

    expect(thrown[0]!.message).toContain(marker)
    expect(process.events.map(event => event.name)).toEqual(['kafka.failure'])
    expect(inspect([process.events, process.status, process.attributes], { depth: Infinity })).not.toContain(marker)
  })

  it('records the stack and its causes under errorDetail debug', async () => {
    instrument({ errorDetail: 'debug' })
    const { broker } = await boot('ot-fail')

    broker.produce({ topic: 'ot-f', value: 'f1' })
    await broker.committedOn('ot-f', 1)
    const process = one(await spans(1), 'process ot-f')

    const error = thrown[0]!
    const exception = process.events.find(event => event.name === 'exception')
    expect(exception?.attributes).toStrictEqual({
      'exception.type': 'ErrListener',
      'exception.message': error.message,
      'exception.stacktrace': `${error.stack}\nCaused by: ${(error.cause as Error).stack}`,
    })
  })

  it('records an error the failure channel recorded once, when it also ends the delivery', async () => {
    const sendError = new ErrSink('retry topic down')
    instrument()
    const { broker } = await boot('ot-retry', k => k, {
      sendError: message => (message.topic === 'ot-r-ot-rg-retry-0' ? sendError : undefined),
    })

    broker.produce({ topic: 'ot-r', value: 'r1' })
    const done = await spans(2)

    const process = one(done, 'process ot-r')
    expect(
      process.events.filter(event => event.name === 'exception').map(e => e.attributes?.['exception.type']),
    ).toEqual(['ErrListener', 'ErrSink'])
    expect(process.status.code).toBe(SpanStatusCode.ERROR)
    expect(process.attributes['error.type']).toBe('ErrSink')
  })

  it('records an error that escapes the delivery without a failure once', async () => {
    instrument()
    const { broker } = await boot('ot-fail', k =>
      k.retryStrategy({ topics: () => [], dispatch: delivery => delivery.invoke() }),
    )

    broker.produce({ topic: 'ot-f', value: 'f1' })
    const process = one(await spans(1), 'process ot-f')

    expect(process.events.map(event => event.name)).toEqual(['exception'])
    expect(process.status.code).toBe(SpanStatusCode.ERROR)
  })

  it('records the metrics with their units, attributes and durations in seconds', async () => {
    instrument()
    const gate = deferred<void>()
    const { broker, template } = await boot('ot-basic', k => k, { sendGate: gate.promise })
    const held = deferred<void>()
    otHeld = held.promise
    vi.useFakeTimers({ toFake: ['performance'] })

    // The send takes 250 ms, the delivery 500 ms.
    const sending = template.send('ot-t', 'v')
    vi.advanceTimersByTime(250)
    gate.resolve()
    await sending
    await otStarted.promise
    vi.advanceTimersByTime(500)
    held.resolve()
    await broker.committedOn('ot-t', 1)
    await spans(2)

    const descriptors = (await all()).map(metric => [metric.descriptor.name, metric.descriptor.unit])
    expect(descriptors).toEqual(
      expect.arrayContaining([
        ['messaging.client.operation.duration', 's'],
        ['messaging.client.sent.messages', '{message}'],
        ['messaging.client.consumed.messages', '{message}'],
        ['messaging.process.duration', 's'],
      ]),
    )
    const send = { 'messaging.system': 'kafka', 'messaging.operation.type': 'send', 'messaging.operation.name': 'send' }
    const [duration] = await points('messaging.client.operation.duration')
    expect(duration!.attributes).toStrictEqual({ ...send, 'messaging.destination.name': 'ot-t' })
    const sendValue = duration!.value as { count: number; sum: number; buckets: { boundaries: number[] } }
    expect([sendValue.count, sendValue.sum, sendValue.buckets.boundaries]).toEqual([1, 0.25, BUCKETS])
    expect((await points('messaging.client.sent.messages')).map(p => [p.attributes, p.value])).toEqual([
      [{ ...send, 'messaging.destination.name': 'ot-t' }, 1],
    ])
    expect((await points('messaging.client.consumed.messages')).map(p => [p.attributes, p.value])).toEqual([
      [
        {
          'messaging.system': 'kafka',
          'messaging.operation.name': 'process',
          'messaging.destination.name': 'ot-t',
          'messaging.destination.partition.id': '0',
          'messaging.consumer.group.name': 'ot-g',
        },
        1,
      ],
    ])
    const process = await points('messaging.process.duration')
    expect(process.map(p => p.attributes)).toEqual([
      {
        'messaging.system': 'kafka',
        'messaging.operation.name': 'process',
        'messaging.destination.name': 'ot-t',
        'messaging.consumer.group.name': 'ot-g',
      },
    ])
    const processValue = process[0]!.value as { count: number; sum: number; buckets: { boundaries: number[] } }
    expect([processValue.count, processValue.sum, processValue.buckets.boundaries]).toEqual([1, 0.5, BUCKETS])
  })

  it('records a delivery and a send that reject with undefined as failed', async () => {
    instrument()
    const handle = tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle)
    const send = tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send)
    const ctx = {
      instance: 'default',
      groupId: 'g',
      topic: 't',
      partition: 0,
      offset: 1n,
      ...bareRecord(),
      wrap: () => undefined,
    } satisfies KafkaHandleContext

    // oxlint-disable-next-line prefer-promise-reject-errors -- a strategy or a producer may reject with anything
    await handle.tracePromise(() => Promise.reject(undefined), ctx).catch(() => undefined)
    // oxlint-disable-next-line prefer-promise-reject-errors -- as above
    await send
      .tracePromise(() => Promise.reject(undefined), { instance: 'default', records: [] })
      .catch(() => undefined)
    const done = await spans(2)

    for (const span of [one(done, 'process t'), one(done, 'send')]) {
      expect(span.status.code).toBe(SpanStatusCode.ERROR)
      expect(span.attributes['error.type']).toBe('_OTHER')
      expect(span.events.map(event => event.name)).toEqual(['exception'])
    }
    expect((await points('messaging.process.duration')).map(p => p.attributes['error.type'])).toEqual(['_OTHER'])
    expect((await points('messaging.client.operation.duration')).map(p => p.attributes['error.type'])).toEqual([
      '_OTHER',
    ])
  })

  it('ends the spans it started before it was stopped', async () => {
    const gate = deferred<void>()
    const stop = instrument()
    const { template } = await boot('ot-basic', k => k, { sendGate: gate.promise })

    const sending = template.send('ot-t', 'v')
    stop()
    // A send and a delivery that start after the stop and settle while the first send is still open.
    const lateRecord = { topic: 'ot-late', setHeader: () => undefined }
    await tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).tracePromise(async () => undefined, {
      instance: 'default',
      records: [lateRecord],
    })
    await tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle).tracePromise(async () => undefined, {
      instance: 'default',
      groupId: 'g',
      topic: 'ot-late',
      partition: 0,
      offset: 0n,
      ...bareRecord(),
      wrap: () => undefined,
    })
    gate.resolve()
    await sending

    expect(ended.map(span => span.name)).toEqual(['send ot-t'])
    expect(
      (await points('messaging.client.sent.messages')).map(p => p.attributes['messaging.destination.name']),
    ).toEqual(['ot-t'])
    expect(await points('messaging.process.duration')).toEqual([])
  })

  it('adds error.type to the send metrics of a failed send', async () => {
    instrument()
    const { template } = await boot('ot-basic', k => k, { sendError: () => new ErrSink('down') })

    await template.send('ot-t', 'v').catch(() => undefined)
    await spans(1)

    expect((await points('messaging.client.sent.messages')).map(p => p.attributes['error.type'])).toEqual(['ErrSink'])
    expect((await points('messaging.client.operation.duration')).map(p => p.attributes['error.type'])).toEqual([
      'ErrSink',
    ])
  })

  it('reports the lag of each partition as a gauge', async () => {
    instrument()
    const { broker } = await boot('ot-basic', k => k.lagInterval(1000))

    broker.fireLag('ot-g', new Map([['ot-t', [3n, -1n]]]))

    expect((await points('kafka.consumer.lag')).map(p => [p.attributes, p.value])).toEqual([
      [
        {
          'kafka.instance': 'default',
          'kafka.consumer.id': 'ot-g#1',
          'messaging.destination.name': 'ot-t',
          'messaging.destination.partition.id': '0',
          'messaging.consumer.group.name': 'ot-g',
        },
        3,
      ],
    ])
    expect((await all()).find(metric => metric.descriptor.name === 'kafka.consumer.lag')?.descriptor.unit).toBe(
      '{message}',
    )
  })

  // A delta reader exports only what the callback observes now; a cumulative one keeps the last value of a series.
  it('stops reporting a topic a later sample has no partition of, and keeps instances and consumers apart', async () => {
    const deltaReader = new PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.DELTA),
      exportIntervalMillis: 3_600_000,
    })
    const deltaProvider = new MeterProvider({ readers: [deltaReader] })
    stops.push(() => void deltaProvider.shutdown())
    instrument({ meterProvider: deltaProvider })
    const lagPoints = async () =>
      (await deltaReader.collect()).resourceMetrics.scopeMetrics
        .flatMap(scope => scope.metrics)
        .filter(metric => metric.descriptor.name === 'kafka.consumer.lag')
        .flatMap(metric => metric.dataPoints as Array<{ attributes: Attributes; value: unknown }>)
        .map(p => [p.attributes['kafka.instance'], p.attributes['kafka.consumer.id'], p.value])
    const lag = channel(KAFKA_CHANNELS.lag)
    const sample = (
      instance: string,
      consumer: string,
      partitions: KafkaLagMessage['partitions'],
    ): KafkaLagMessage => ({ instance, groupId: 'g', consumer, topics: ['t'], partitions })

    lag.publish(sample('a', 'g#1', [{ topic: 't', partition: 0, lag: 1n }]))
    lag.publish(sample('b', 'g#1', [{ topic: 't', partition: 0, lag: 2n }]))
    // A second consumer of the same group, instance and topic, owning another partition.
    lag.publish(sample('b', 'g#2', [{ topic: 't', partition: 1, lag: 5n }]))
    expect(await lagPoints()).toEqual([
      ['a', 'g#1', 1],
      ['b', 'g#1', 2],
      ['b', 'g#2', 5],
    ])

    lag.publish(sample('a', 'g#1', []))
    lag.publish(sample('b', 'g#1', []))
    expect(await lagPoints()).toEqual([['b', 'g#2', 5]])
  })

  it('leaves out an offset past the largest safe integer', async () => {
    instrument()
    const handle = tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle)
    const ctx = {
      instance: 'default',
      groupId: 'g',
      topic: 't',
      partition: 0,
      offset: 9007199254740993n,
      ...bareRecord(),
      wrap: () => undefined,
    } satisfies KafkaHandleContext

    await handle.tracePromise(async () => undefined, ctx)
    const process = one(await spans(1), 'process t')

    expect(process.attributes['messaging.destination.partition.id']).toBe('0')
    expect(Object.keys(process.attributes)).not.toContain('messaging.kafka.offset')
  })

  it('puts neither the record key nor its value in any attribute', async () => {
    instrument()
    const { broker, template } = await boot('ot-basic')

    await template.send('ot-t', 'value-9e2b', { key: 'key-9e2b' })
    await broker.committedOn('ot-t', 1)
    const done = await spans(2)

    const values = [
      ...done.flatMap(span => [
        ...Object.values(span.attributes),
        ...span.events.flatMap(event => Object.values(event.attributes ?? {})),
      ]),
      ...(await all()).flatMap(metric =>
        (metric.dataPoints as Array<{ attributes: Attributes }>).flatMap(p => Object.values(p.attributes)),
      ),
    ]
    expect(values.length).toBeGreaterThan(10)
    expect(values.filter(value => value === 'value-9e2b' || value === 'key-9e2b')).toEqual([])
  })

  it('records nothing once stopped', async () => {
    const stop = instrument()
    const { broker, template } = await boot('ot-basic', k => k.lagInterval(1000))
    stop()

    await template.send('ot-t', 'v')
    await broker.committedOn('ot-t', 1)
    broker.fireLag('ot-g', new Map([['ot-t', [3n]]]))

    expect(ended).toEqual([])
    expect(await points('messaging.client.sent.messages')).toEqual([])
    expect(await points('kafka.consumer.lag')).toEqual([])
  })

  it('still counts a failed send whose span the tracer could not start, without a duration', async () => {
    vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const tracer = {
      startSpan: () => {
        throw new ErrListener('tracer broken')
      },
    } as unknown as Tracer
    instrument({ tracerProvider: { getTracer: () => tracer } as TracerProvider })
    const { template } = await boot('ot-basic', k => k, { sendError: () => new ErrSink('down') })

    await template.send('ot-t', 'v').catch(() => undefined)

    expect((await points('messaging.client.sent.messages')).map(p => [p.attributes['error.type'], p.value])).toEqual([
      ['ErrSink', 1],
    ])
    expect(await points('messaging.client.operation.duration')).toEqual([])
  })

  it('records with the global meter provider when given none', async () => {
    metrics.setGlobalMeterProvider(meterProvider)
    stops.push(instrumentKafka())
    const { template } = await boot('ot-basic')

    await template.send('ot-t', 'v')

    expect(
      (await points('messaging.client.sent.messages')).map(p => [p.attributes['messaging.destination.name'], p.value]),
    ).toEqual([['ot-t', 1]])
  })

  it('gives a propagator that lists headers the name of every record header, and each value as text', async () => {
    const seen: unknown[] = []
    propagation.disable()
    propagation.setGlobalPropagator({
      inject: () => undefined,
      extract: (active, carrier, getter) => {
        seen.push([getter.keys(carrier), getter.get(carrier, 'x-a')])
        return active
      },
      fields: () => [],
    })
    instrument()
    const { broker } = await boot('ot-basic')

    broker.produce({ topic: 'ot-t', value: 'v', headers: { 'x-a': '1', 'x-b': '2' } })
    await broker.committedOn('ot-t', 1)

    expect(seen).toEqual([[['x-a', 'x-b'], '1']])
  })

  it('leaves a failure published outside any span unrecorded', () => {
    const reported = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    instrument()

    channel(KAFKA_CHANNELS.failure).publish({
      instance: 'default',
      groupId: 'g',
      topic: 't',
      partition: 0,
      offset: 0n,
      ...bareRecord(),
      stage: 'recover',
      attempt: 1,
      error: new ErrSink('down'),
      capped: false,
    } satisfies KafkaFailure)

    expect(reported).not.toHaveBeenCalled()
    expect(ended).toEqual([])
  })

  it('records the type and message of an error, or a cause, that has no stack under errorDetail debug', async () => {
    instrument({ errorDetail: 'debug' })
    const handle = tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle)
    const deliver = (topic: string, error: unknown) =>
      handle
        // oxlint-disable-next-line prefer-promise-reject-errors -- a listener may reject with anything
        .tracePromise(() => Promise.reject(error), {
          instance: 'default',
          groupId: 'g',
          topic,
          partition: 0,
          offset: 0n,
          ...bareRecord(),
          wrap: () => undefined,
        })
        .catch(() => undefined)
    const outer = new ErrSink('outer', { cause: 'inner' })

    await deliver('t-text', 'down')
    await deliver('t-cause', outer)
    const done = await spans(2)

    const stackOf = (name: string) =>
      one(done, name).events.find(event => event.name === 'exception')?.attributes?.['exception.stacktrace']
    expect(stackOf('process t-text')).toBe('_OTHER: down')
    expect(stackOf('process t-cause')).toBe(`${outer.stack}\nCaused by: _OTHER: inner`)
  })

  it('reports a tracer that throws to diag.error and still commits the record', async () => {
    const reported = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const tracer = {
      startSpan: () => {
        throw new ErrSink('tracer broken')
      },
    } as unknown as Tracer
    instrument({ tracerProvider: { getTracer: () => tracer } as TracerProvider })
    const { broker, template } = await boot('ot-basic')

    await template.send('ot-t', 'v')
    await broker.committedOn('ot-t', 1)

    // Once for the send's start, once for the delivery's.
    expect(reported).toHaveBeenCalledTimes(2)
    expect(reported.mock.calls.map(call => call[1] instanceof ErrSink)).toEqual([true, true])
  })
})
