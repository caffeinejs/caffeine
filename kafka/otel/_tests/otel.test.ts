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
import {
  baseMetadataChannel,
  connectionsConnectsChannel,
  consumerCommitsChannel,
  consumerFetchesChannel,
  consumerGroupChannel,
} from '@platformatic/kafka'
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
  KafkaClientOwner,
  type KafkaFailure,
  type KafkaHandleContext,
  type KafkaLagMessage,
  type KafkaSendContext,
} from '../../observability/observability.js'
import { KafkaProducer } from '../../producer.js'
import { retryTopics } from '../../retry/retry.js'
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
const REBALANCE_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120]

// --- handlers (module scope; each test resets the state it uses) -----------------------------------------------

let thrown: Error[] = []
let otStarted = deferred<void>()
let otHeld: Promise<void> = Promise.resolve()

@KafkaHandler()
@Profile('ot-basic')
class BasicConsumer {
  @KafkaListener({ topics: 'ot-t', groupID: 'ot-g' })
  async on(): Promise<void> {
    otStarted.resolve()
    await otHeld
  }
}

@KafkaHandler([KafkaProducer])
@Profile('ot-children')
class ChildrenConsumer {
  readonly #kafkaProducer: KafkaProducer

  constructor(kafkaProducer: KafkaProducer) {
    this.#kafkaProducer = kafkaProducer
  }

  @KafkaListener({ topics: 'ot-c', groupID: 'ot-cg' })
  @KafkaParams(k => [k.context()])
  async on(ctx: KafkaContext): Promise<void> {
    trace.getTracer('x').startSpan('inner').end()
    await ctx.send('ot-out-a', 1)
    await this.#kafkaProducer.send('ot-out-b', 2)
  }
}

@KafkaHandler()
@Profile('ot-retry')
class RetryConsumer {
  @KafkaListener({ topics: 'ot-r', groupID: 'ot-rg' })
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
  @KafkaListener({ topics: 'ot-f', groupID: 'ot-fg' })
  on(message: KafkaMessage): void {
    const error = new ErrListener(`cannot handle ${String(message.value)}`, { cause: new Error('root cause') })
    thrown.push(error)
    throw error
  }
}

@KafkaHandler()
@Profile('ot-batch')
class BatchConsumer {
  @KafkaListener({ topics: 'ot-b', groupID: 'ot-bg', batch: 3 })
  on(): void {}
}

// --- harness ---------------------------------------------------------------------------------------------------

let ended: ReadableSpan[] = []
let waiters: Array<{ count: number; resolve: () => void }> = []
let latch: SpanProcessor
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
  latch = {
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
  return { broker, kafkaProducer: app.container.get<KafkaProducer>(KafkaProducer) }
}

const named = (all: readonly ReadableSpan[], name: string): ReadableSpan[] => all.filter(span => span.name === name)

function one(all: readonly ReadableSpan[], name: string): ReadableSpan {
  const found = named(all, name)
  expect(found).toHaveLength(1)
  return found[0]!
}

const parentOf = (span: ReadableSpan): string | undefined => span.parentSpanContext?.spanId

const stageChannel = (name: string, stage: string) => channel(`tracing:${name}:${stage}`)

// Publishes one operation on a library tracing channel, in the order `traceCallback` of Node does.
// `async`: start, end, then asyncStart and asyncEnd, with `error` before them when it failed. `sync`: start, error,
// end (it threw before going asynchronous). `early`: start, error, asyncStart, asyncEnd, end (its callback ran at once).
// `after` is how long, in milliseconds of the fake clock, passes after a stage.
function operate(
  name: string,
  event: Record<string, unknown>,
  options: { error?: Error; shape?: 'async' | 'sync' | 'early'; after?: Record<string, number> } = {},
): void {
  const stages: Record<string, string[]> = {
    async: ['start', 'end', 'error', 'asyncStart', 'asyncEnd'],
    sync: ['start', 'error', 'end'],
    early: ['start', 'error', 'asyncStart', 'asyncEnd', 'end'],
  }
  for (const stage of stages[options.shape ?? 'async']!) {
    if (stage === 'error') {
      if (options.error === undefined) {
        continue
      }
      event.error = options.error
    }
    stageChannel(name, stage).publish(event)
    const elapsed = options.after?.[stage]
    if (elapsed !== undefined) {
      vi.advanceTimersByTime(elapsed)
    }
  }
}

const networkError = (): Error => Object.assign(new Error('x'), { name: 'NetworkError' })
const clientEvent = (operation: string, context: unknown): Record<string, unknown> => ({
  client: { context, currentMetadata: undefined },
  operation,
})
const connectEvent = (context: unknown, operation = 'connect'): Record<string, unknown> => ({
  connection: { context },
  operation,
})
const owner = (): KafkaClientOwner => new KafkaClientOwner('orders', 'g1')
const count = (point: { value: unknown }): number => (point.value as { count: number }).count
const sum = (point: { value: unknown }): number => (point.value as { sum: number }).sum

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
    const { broker, kafkaProducer } = await boot('ot-basic')

    await kafkaProducer.send('ot-t', 'v')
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

  it("links a stream batch's send span to each writer, and gives each record its writer's trace", async () => {
    instrument()
    const { broker, kafkaProducer } = await boot('ot-basic')
    const tracer = trace.getTracer('ot-writers')
    const writers = [tracer.startSpan('writer a'), tracer.startSpan('writer b')]
    const stream = kafkaProducer.asStream({ batchSize: 2, batchTime: -1 })

    for (const [index, writer] of writers.entries()) {
      context.with(trace.setSpan(context.active(), writer), () => stream.write({ topic: 'ot-stream', value: index }))
    }
    await stream.close()
    for (const writer of writers) {
      writer.end()
    }
    const done = await spans(3)

    const send = one(done, 'send ot-stream')
    expect(send.links.map(link => link.context.spanId)).toEqual(writers.map(writer => writer.spanContext().spanId))
    for (const [index, writer] of writers.entries()) {
      const headers = broker.sent[index]!.headers as Map<string, unknown>
      expect(String(headers.get('traceparent'))).toBe(
        `00-${writer.spanContext().traceId}-${writer.spanContext().spanId}-01`,
      )
    }
  })

  it('gives a stream record written before instrumentation started no trace headers, whatever subscribes to the send channel', async ({
    onTestFinished,
  }) => {
    const other = { start: () => undefined }
    tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).subscribe(other)
    onTestFinished(() => tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).unsubscribe(other))
    const { broker, kafkaProducer } = await boot('ot-basic')
    const writer = trace.getTracer('ot-writers').startSpan('writer')
    const stream = kafkaProducer.asStream({ batchSize: 2, batchTime: -1 })
    context.with(trace.setSpan(context.active(), writer), () => stream.write({ topic: 'ot-stream', value: 0 }))

    instrument()
    context.with(trace.setSpan(context.active(), writer), () => stream.write({ topic: 'ot-stream', value: 1 }))
    await stream.close()
    writer.end()

    const [early, late] = broker.sent.map(record => record.headers as Map<string, unknown>)
    expect(early!.has('traceparent')).toBe(false)
    expect(String(late!.get('traceparent'))).toBe(
      `00-${writer.spanContext().traceId}-${writer.spanContext().spanId}-01`,
    )
  })

  it("starts a new trace for a stream batch's send span when the write that closed the batch was not traced", async () => {
    const stop = instrument()
    const { kafkaProducer } = await boot('ot-basic')
    const tracer = trace.getTracer('ot-writers')
    const [first, last] = [tracer.startSpan('writer first'), tracer.startSpan('writer last')]
    const stream = kafkaProducer.asStream({ batchSize: 10, batchTime: -1 })

    context.with(trace.setSpan(context.active(), first!), () => stream.write({ topic: 'ot-stream', value: 0 }))
    stop()
    context.with(trace.setSpan(context.active(), last!), () => stream.write({ topic: 'ot-stream', value: 1 }))
    instrument()
    await stream.close()
    first!.end()
    last!.end()
    const done = await spans(3)

    const send = one(done, 'send ot-stream')
    expect(parentOf(send)).toBe(undefined)
    expect(send.spanContext().traceId).not.toBe(first!.spanContext().traceId)
  })

  it('keeps no write context once stopped, while a send it traced is still open', async () => {
    const gate = deferred<void>()
    const stop = instrument()
    const { broker, kafkaProducer } = await boot('ot-basic', k => k, { sendGate: gate.promise })
    const writer = trace.getTracer('ot-writers').startSpan('writer')
    const stream = kafkaProducer.asStream({ batchSize: 10, batchTime: -1 })

    const sending = kafkaProducer.send('ot-t', 'v')
    stop()
    context.with(trace.setSpan(context.active(), writer), () => stream.write({ topic: 'ot-stream', value: 0 }))
    instrument()
    gate.resolve()
    await sending
    await stream.close()
    writer.end()

    const streamed = broker.sent.find(record => record.topic === 'ot-stream')!
    expect((streamed.headers as Map<string, unknown>).has('traceparent')).toBe(false)
  })

  it("makes each stream batch's send span the child of the writer whose record closed the batch", async () => {
    instrument()
    const { kafkaProducer } = await boot('ot-basic')
    const tracer = trace.getTracer('ot-writers')
    const writers = ['a', 'b', 'c', 'd'].map(name => tracer.startSpan(`writer ${name}`))
    const stream = kafkaProducer.asStream({ batchSize: 2, batchTime: -1 })

    for (const [index, writer] of writers.entries()) {
      context.with(trace.setSpan(context.active(), writer), () => stream.write({ topic: 'ot-stream', value: index }))
    }
    await stream.close()
    for (const writer of writers) {
      writer.end()
    }
    const done = await spans(6)

    const sends = named(done, 'send ot-stream')
    expect(sends.map(parentOf)).toEqual([writers[1]!.spanContext().spanId, writers[3]!.spanContext().spanId])
    expect(sends.map(send => send.links.map(link => link.context.spanId))).toEqual([
      [writers[0]!.spanContext().spanId, writers[1]!.spanContext().spanId],
      [writers[2]!.spanContext().spanId, writers[3]!.spanContext().spanId],
    ])
  })

  it('names a send of several topics send, with the record count', async () => {
    instrument()
    const { kafkaProducer } = await boot('ot-basic')

    await kafkaProducer.sendBatch([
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
    const { broker, kafkaProducer } = await boot('ot-basic', k => k, { sendGate: gate.promise })
    const held = deferred<void>()
    otHeld = held.promise
    vi.useFakeTimers({ toFake: ['performance'] })

    // The send takes 250 ms, the delivery 500 ms.
    const sending = kafkaProducer.send('ot-t', 'v')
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
      groupID: 'g',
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
    const { kafkaProducer } = await boot('ot-basic', k => k, { sendGate: gate.promise })

    const sending = kafkaProducer.send('ot-t', 'v')
    stop()
    // A send and a delivery that start after the stop and settle while the first send is still open.
    const lateRecord = {
      topic: 'ot-late',
      message: { topic: 'ot-late', value: 'late' },
      setHeader: () => undefined,
    }
    await tracingChannel<KafkaSendContext>(KAFKA_CHANNELS.send).tracePromise(async () => undefined, {
      instance: 'default',
      records: [lateRecord],
    })
    await tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle).tracePromise(async () => undefined, {
      instance: 'default',
      groupID: 'g',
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
    const { kafkaProducer } = await boot('ot-basic', k => k, { sendError: () => new ErrSink('down') })

    await kafkaProducer.send('ot-t', 'v').catch(() => undefined)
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
    ): KafkaLagMessage => ({ instance, groupID: 'g', consumer, topics: ['t'], partitions })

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
      groupID: 'g',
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
    const { broker, kafkaProducer } = await boot('ot-basic')

    await kafkaProducer.send('ot-t', 'value-9e2b', { key: 'key-9e2b' })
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
    const { broker, kafkaProducer } = await boot('ot-basic', k => k.lagInterval(1000))
    stop()

    await kafkaProducer.send('ot-t', 'v')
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
    const { kafkaProducer } = await boot('ot-basic', k => k, { sendError: () => new ErrSink('down') })

    await kafkaProducer.send('ot-t', 'v').catch(() => undefined)

    expect((await points('messaging.client.sent.messages')).map(p => [p.attributes['error.type'], p.value])).toEqual([
      ['ErrSink', 1],
    ])
    expect(await points('messaging.client.operation.duration')).toEqual([])
  })

  it('records with the global meter provider when given none', async () => {
    metrics.setGlobalMeterProvider(meterProvider)
    stops.push(instrumentKafka())
    const { kafkaProducer } = await boot('ot-basic')

    await kafkaProducer.send('ot-t', 'v')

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
      groupID: 'g',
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
          groupID: 'g',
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
    const { broker, kafkaProducer } = await boot('ot-basic')

    await kafkaProducer.send('ot-t', 'v')
    await broker.committedOn('ot-t', 1)

    // Once for the send's start, once for the delivery's.
    expect(reported).toHaveBeenCalledTimes(2)
    expect(reported.mock.calls.map(call => call[1] instanceof ErrSink)).toEqual([true, true])
  })

  describe("the library's clients", () => {
    const COMMIT = {
      'messaging.system': 'kafka',
      'messaging.operation.type': 'settle',
      'messaging.operation.name': 'commit',
      'kafka.instance': 'orders',
      'messaging.consumer.group.name': 'g1',
    }
    const FETCH = {
      ...COMMIT,
      'messaging.operation.type': 'receive',
      'messaging.operation.name': 'fetch',
    }

    it("records a commit and a fetch of an instance's consumer on the operation duration", async () => {
      instrument()
      vi.useFakeTimers({ toFake: ['performance'] })

      operate(consumerCommitsChannel.name, clientEvent('commit', owner()), { after: { end: 250 } })
      operate(consumerFetchesChannel.name, clientEvent('fetch', owner()), { after: { end: 500 } })

      const found = await points('messaging.client.operation.duration')
      expect(found.map(point => point.attributes)).toEqual([COMMIT, FETCH])
      expect(found.map(count)).toEqual([1, 1])
      expect(found.map(sum)).toEqual([0.25, 0.5])
    })

    it('records the duration of a commit in seconds', async () => {
      instrument()
      vi.useFakeTimers({ toFake: ['performance'] })
      const event = clientEvent('commit', owner())

      stageChannel(consumerCommitsChannel.name, 'start').publish(event)
      stageChannel(consumerCommitsChannel.name, 'end').publish(event)
      vi.advanceTimersByTime(250)
      stageChannel(consumerCommitsChannel.name, 'asyncStart').publish(event)
      // The library's callback runs here, and is no part of the commit.
      vi.advanceTimersByTime(100)
      stageChannel(consumerCommitsChannel.name, 'asyncEnd').publish(event)

      expect((await points('messaging.client.operation.duration')).map(sum)).toEqual([0.25])
    })

    it('adds error.type to a commit that failed', async () => {
      instrument()

      operate(consumerCommitsChannel.name, clientEvent('commit', owner()), { error: networkError() })

      const found = await points('messaging.client.operation.duration')
      expect(found.map(point => point.attributes)).toEqual([{ ...COMMIT, 'error.type': 'NetworkError' }])
      expect(found.map(count)).toEqual([1])
    })

    it.each([
      { name: 'threw before it went asynchronous', shape: 'sync' },
      { name: 'called back synchronously', shape: 'early' },
    ] as const)('records a failed commit that $name once, up to its failure', async ({ shape }) => {
      instrument()
      vi.useFakeTimers({ toFake: ['performance'] })

      operate(consumerCommitsChannel.name, clientEvent('commit', owner()), {
        error: networkError(),
        shape,
        after: { start: 250, asyncStart: 100 },
      })

      const found = await points('messaging.client.operation.duration')
      expect(found.map(point => point.attributes)).toEqual([{ ...COMMIT, 'error.type': 'NetworkError' }])
      expect(found.map(count)).toEqual([1])
      expect(found.map(sum)).toEqual([0.25])
    })

    it('records a group join as a rebalance, and no other group operation', async () => {
      instrument()
      vi.useFakeTimers({ toFake: ['performance'] })

      operate(consumerGroupChannel.name, clientEvent('joinGroup', owner()), { after: { end: 500 } })
      for (const operation of ['syncGroup', 'leaveGroup', 'findGroupCoordinator']) {
        operate(consumerGroupChannel.name, clientEvent(operation, owner()), { after: { end: 125 } })
      }

      const found = await points('kafka.consumer.rebalance.duration')
      expect(found.map(point => point.attributes)).toEqual([
        { 'kafka.instance': 'orders', 'messaging.consumer.group.name': 'g1' },
      ])
      expect(found.map(count)).toEqual([1])
      expect(found.map(sum)).toEqual([0.5])
      expect(found.map(point => (point.value as { buckets: { boundaries: number[] } }).buckets.boundaries)).toEqual([
        REBALANCE_BUCKETS,
      ])
      expect(
        (await all()).find(metric => metric.descriptor.name === 'kafka.consumer.rebalance.duration')?.descriptor.unit,
      ).toBe('s')
    })

    it('counts each connection attempt once, with error.type when it failed', async () => {
      instrument()

      operate(connectionsConnectsChannel.name, connectEvent(owner()))
      operate(connectionsConnectsChannel.name, connectEvent(owner()), { error: networkError() })
      operate(connectionsConnectsChannel.name, connectEvent(owner()), { error: networkError(), shape: 'sync' })

      const attributes = { 'kafka.instance': 'orders', 'messaging.consumer.group.name': 'g1' }
      expect((await points('kafka.client.connects')).map(point => [point.attributes, point.value])).toEqual([
        [attributes, 1],
        [{ ...attributes, 'error.type': 'NetworkError' }, 2],
      ])
      expect((await all()).find(metric => metric.descriptor.name === 'kafka.client.connects')?.descriptor.unit).toBe(
        '{connection}',
      )
    })

    it('leaves the group out of a connect of a client that has none', async () => {
      instrument()

      operate(connectionsConnectsChannel.name, connectEvent(new KafkaClientOwner('orders')))

      // Strict: `toEqual` would let a group of `undefined` pass.
      expect((await points('kafka.client.connects')).map(point => [point.attributes, point.value])).toStrictEqual([
        [{ 'kafka.instance': 'orders' }, 1],
      ])
    })

    it('does not count a connect on a connection already open', async () => {
      instrument()
      const event = connectEvent(owner())

      stageChannel(connectionsConnectsChannel.name, 'start').publish(event)
      stageChannel(connectionsConnectsChannel.name, 'end').publish(event)

      expect(await points('kafka.client.connects')).toEqual([])
    })

    it('does not count a re-authentication as a connection attempt', async () => {
      instrument()
      const event = connectEvent(owner(), 'reauthenticate')

      stageChannel(connectionsConnectsChannel.name, 'asyncStart').publish(event)
      stageChannel(connectionsConnectsChannel.name, 'asyncEnd').publish(event)

      expect(await points('kafka.client.connects')).toEqual([])
    })

    it('records nothing for a client no instance created', async () => {
      instrument()

      for (const context of [undefined, { instance: 'orders', groupID: 'g1' }]) {
        operate(consumerCommitsChannel.name, clientEvent('commit', context))
        operate(consumerFetchesChannel.name, clientEvent('fetch', context))
        operate(consumerGroupChannel.name, clientEvent('joinGroup', context))
        operate(connectionsConnectsChannel.name, connectEvent(context))
      }

      expect(await points('messaging.client.operation.duration')).toEqual([])
      expect(await points('kafka.consumer.rebalance.duration')).toEqual([])
      expect(await points('kafka.client.connects')).toEqual([])
    })

    it("records nothing from the library's channels once stopped", async () => {
      const stop = instrument()
      stop()

      operate(consumerCommitsChannel.name, clientEvent('commit', owner()))
      operate(connectionsConnectsChannel.name, connectEvent(owner()))

      expect(await points('messaging.client.operation.duration')).toEqual([])
      expect(await points('kafka.client.connects')).toEqual([])
    })
  })

  describe('the cluster id', () => {
    const metadata = (instance: string, id: string | null): Record<string, unknown> => ({
      client: { context: new KafkaClientOwner(instance), currentMetadata: { id } },
    })

    it("puts the cluster id an instance's client read on its send and process spans", async () => {
      instrument()
      operate(baseMetadataChannel.name, metadata('default', 'cluster-1'))
      const { kafkaProducer } = await boot('ot-basic')

      await kafkaProducer.send('ot-t', 'v')
      const done = await spans(2)

      expect(one(done, 'send ot-t').attributes['kafka.cluster.id']).toBe('cluster-1')
      expect(one(done, 'process ot-t').attributes['kafka.cluster.id']).toBe('cluster-1')
    })

    it('leaves the cluster id out until a client of the instance read it, and adds it to a span that ends after', async () => {
      instrument()
      const held = deferred<void>()
      otHeld = held.promise
      const { kafkaProducer } = await boot('ot-basic')
      operate(baseMetadataChannel.name, metadata('other', 'cluster-x'))
      operate(baseMetadataChannel.name, metadata('default', null))
      operate(baseMetadataChannel.name, metadata('default', ''))

      await kafkaProducer.send('ot-t', 'v')
      await otStarted.promise

      expect(Object.keys(one(await spans(1), 'send ot-t').attributes)).not.toContain('kafka.cluster.id')
      operate(baseMetadataChannel.name, metadata('default', 'cluster-1'))
      held.resolve()
      expect(one(await spans(2), 'process ot-t').attributes['kafka.cluster.id']).toBe('cluster-1')
    })

    it('reads no cluster id from a client no instance created, and reports nothing for it', async () => {
      const reported = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
      instrument()
      const { kafkaProducer } = await boot('ot-basic')

      for (const context of [undefined, { instance: 'default' }]) {
        operate(baseMetadataChannel.name, { client: { context, currentMetadata: { id: 'cluster-x' } } })
      }
      await kafkaProducer.send('ot-t', 'v')

      expect(Object.keys(one(await spans(1), 'send ot-t').attributes)).not.toContain('kafka.cluster.id')
      expect(reported).not.toHaveBeenCalled()
    })

    it('adds the cluster id read before the stop to a span that ends after it', async () => {
      const gate = deferred<void>()
      const stop = instrument()
      const { kafkaProducer } = await boot('ot-basic', k => k, { sendGate: gate.promise })

      const sending = kafkaProducer.send('ot-t', 'v')
      operate(baseMetadataChannel.name, metadata('default', 'cluster-1'))
      stop()
      gate.resolve()
      await sending

      expect(one(await spans(1), 'send ot-t').attributes['kafka.cluster.id']).toBe('cluster-1')
    })

    it('adds the cluster id to a send span whose own send is the first to read it', async () => {
      const gate = deferred<void>()
      instrument()
      const { kafkaProducer } = await boot('ot-basic', k => k, { sendGate: gate.promise })

      const sending = kafkaProducer.send('ot-t', 'v')
      operate(baseMetadataChannel.name, metadata('default', 'cluster-1'))
      gate.resolve()
      await sending

      expect(one(await spans(1), 'send ot-t').attributes['kafka.cluster.id']).toBe('cluster-1')
    })
  })

  describe('the attribute hooks', () => {
    it('adds what sendAttributes returns to the send span, from the record as given, and to no metric', async () => {
      instrument({ sendAttributes: send => ({ 'app.tenant': String(send.records[0]!.message.key) }) })
      const { kafkaProducer } = await boot('ot-basic')

      await kafkaProducer.send('ot-t', 1, { key: 't1' })
      const send = one(await spans(1), 'send ot-t')

      expect(send.attributes['app.tenant']).toBe('t1')
      for (const name of ['messaging.client.operation.duration', 'messaging.client.sent.messages']) {
        expect((await points(name)).map(point => Object.keys(point.attributes).includes('app.tenant'))).toEqual([false])
      }
    })

    it('adds what processAttributes returns to the process span, from the record, and to no metric', async () => {
      instrument({ processAttributes: delivery => ({ 'app.key': String(delivery.record.key) }) })
      const { broker, kafkaProducer } = await boot('ot-basic')

      await kafkaProducer.send('ot-t', 1, { key: 't1' })
      await broker.committedOn('ot-t', 1)
      const process = one(await spans(2), 'process ot-t')

      expect(process.attributes['app.key']).toBe('t1')
      for (const name of ['messaging.process.duration', 'messaging.client.consumed.messages']) {
        expect((await points(name)).map(point => Object.keys(point.attributes).includes('app.key'))).toEqual([false])
      }
    })

    it('keeps its own attribute when a hook returns the same name', async () => {
      instrument({
        sendAttributes: () => ({ 'messaging.destination.name': 'elsewhere' }),
        processAttributes: () => ({ 'messaging.consumer.group.name': 'other' }),
      })
      const { kafkaProducer } = await boot('ot-basic')

      await kafkaProducer.send('ot-t', 'v')
      const done = await spans(2)

      expect(one(done, 'send ot-t').attributes['messaging.destination.name']).toBe('ot-t')
      expect(one(done, 'process ot-t').attributes['messaging.consumer.group.name']).toBe('ot-g')
    })

    it('leaves the cluster id out until it is known, also when a hook returns one', async () => {
      const guess = () => ({ 'kafka.cluster.id': 'guessed' })
      instrument({ sendAttributes: guess, processAttributes: guess })
      const { kafkaProducer } = await boot('ot-basic')

      await kafkaProducer.send('ot-t', 'v')
      const done = await spans(2)

      expect(Object.keys(one(done, 'send ot-t').attributes)).not.toContain('kafka.cluster.id')
      expect(Object.keys(one(done, 'process ot-t').attributes)).not.toContain('kafka.cluster.id')
    })

    it('drops the attributes of a hook before its own when the tracer limits how many a span has', async () => {
      const limited = new SDKTracerProvider({
        spanLimits: { attributeCountLimit: 7 },
        spanProcessors: [latch],
      })
      const extra = () => ({ 'app.a': 1, 'app.b': 2, 'app.c': 3, 'app.d': 4 })
      instrument({ tracerProvider: limited, sendAttributes: extra, processAttributes: extra })
      const { kafkaProducer } = await boot('ot-basic')

      await kafkaProducer.send('ot-t', 'v')
      const done = await spans(2)

      expect(Object.keys(one(done, 'send ot-t').attributes)).toEqual([
        'messaging.system',
        'messaging.operation.type',
        'messaging.operation.name',
        'messaging.destination.name',
        'app.a',
        'app.b',
        'app.c',
      ])
      expect(Object.keys(one(done, 'process ot-t').attributes)).toEqual([
        'messaging.system',
        'messaging.operation.type',
        'messaging.operation.name',
        'messaging.destination.name',
        'messaging.consumer.group.name',
        'messaging.destination.partition.id',
        'messaging.kafka.offset',
      ])
    })

    it('records the span and reports to diag.error when a hook throws', async () => {
      const reported = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
      const sendError = new ErrSink('send hook')
      const processError = new ErrSink('process hook')
      instrument({
        sendAttributes: () => {
          throw sendError
        },
        processAttributes: () => {
          throw processError
        },
      })
      const { broker, kafkaProducer } = await boot('ot-basic')

      await kafkaProducer.send('ot-t', 'v')
      await broker.committedOn('ot-t', 1)
      const done = await spans(2)

      expect(done.map(span => span.name).toSorted()).toEqual(['process ot-t', 'send ot-t'])
      expect(reported).toHaveBeenCalledTimes(2)
      expect(reported.mock.calls[0]![1]).toBe(sendError)
      expect(reported.mock.calls[1]![1]).toBe(processError)
    })
  })
})
