import { AsyncLocalStorage } from 'node:async_hooks'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { type Attributes, context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { type ReadableSpan, TracerProvider } from '@opentelemetry/sdk-trace'
import { consumerLagChannel, createDiagnosticContext, producerSendsChannel } from '@platformatic/kafka'
import { KafkaInstrumentation } from '@platformatic/kafka-opentelemetry'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { deferred, FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaClients, KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import { ErrKafkaBatchRecord } from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { KafkaClientOwner, recordEvent } from '../../observability/observability.js'
import { KafkaProducer } from '../../producer.js'
import { retryTopics } from '../../retry/retry.js'
import { observeLag, traceDelivery } from '../otel.js'

class ErrListener extends Error {
  override name = 'ErrListener'
}

// --- handlers (module scope; each test resets the state it uses) -----------------------------------------------

// What a listener does with the records of its nth call, counted from 1.
let listen: (records: readonly KafkaMessage[], call: number) => unknown = () => undefined
let calls = 0

@KafkaHandler()
@Profile('ot-one')
class OneConsumer {
  @KafkaListener({ topics: 'ot-t', groupID: 'ot-g' })
  async on(message: KafkaMessage): Promise<void> {
    await listen([message], ++calls)
  }
}

@KafkaHandler()
@Profile('ot-retry')
class RetryConsumer {
  @KafkaListener({ topics: 'ot-r', groupID: 'ot-rg' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  async on(message: KafkaMessage): Promise<void> {
    await listen([message], ++calls)
  }
}

@KafkaHandler()
@Profile('ot-batch')
class BatchConsumer {
  @KafkaListener({ topics: 'ot-b', groupID: 'ot-bg', batch: 3 })
  async on(messages: KafkaMessage[]): Promise<void> {
    await listen(messages, ++calls)
  }
}

// --- harness ---------------------------------------------------------------------------------------------------

let ended: ReadableSpan[] = []
let waiters: Array<{ count: number; resolve: () => void }> = []
let tracerProvider: TracerProvider
let meterProvider: MeterProvider
let reader: PeriodicExportingMetricReader
let stops: Array<() => void> = []
let apps: Array<{ close(): Promise<void> }> = []

const processes = (): ReadableSpan[] => ended.filter(span => span.kind === SpanKind.CONSUMER)

// Resolves with the process spans, by offset, once `count` of them have ended.
async function processed(count: number): Promise<readonly ReadableSpan[]> {
  if (processes().length < count) {
    const { promise, resolve } = Promise.withResolvers<void>()
    waiters.push({ count, resolve })
    await promise
  }
  return processes().toSorted((a, b) => offsetOf(a) - offsetOf(b))
}

const offsetOf = (span: ReadableSpan): number => Number(span.attributes['messaging.kafka.offset'])
const parentOf = (span: ReadableSpan): string | undefined => span.parentSpanContext?.spanId
const statusOf = (span: ReadableSpan): string => SpanStatusCode[span.status.code]
const failuresOf = (span: ReadableSpan): unknown[] =>
  span.events.map(event => [
    event.name,
    event.attributes!['kafka.failure.stage'],
    event.attributes!['kafka.failure.attempt'],
    event.attributes!['error.type'],
  ])

async function points(name: string): Promise<Array<{ attributes: Attributes; value: unknown }>> {
  return (await reader.collect()).resourceMetrics.scopeMetrics
    .flatMap(scope => scope.metrics)
    .filter(metric => metric.descriptor.name === name)
    .flatMap(metric => metric.dataPoints as Array<{ attributes: Attributes; value: unknown }>)
}

beforeEach(() => {
  ended = []
  waiters = []
  calls = 0
  listen = () => undefined
  tracerProvider = new TracerProvider({
    spanProcessors: [
      {
        onStart: () => undefined,
        onEnd: span => {
          ended.push(span)
          for (const waiter of waiters.filter(({ count }) => processes().length >= count)) {
            waiter.resolve()
          }
        },
        forceFlush: async () => undefined,
        shutdown: async () => undefined,
      },
    ],
  })
  reader = new PeriodicExportingMetricReader({
    // The default of the OTLP exporters, under which an SDK keeps a point nobody observes any more.
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 3_600_000,
  })
  meterProvider = new MeterProvider({ readers: [reader] })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  // What an SDK registers by default.
  propagation.setGlobalPropagator(
    new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
  )
  trace.setGlobalTracerProvider(tracerProvider)
})

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close()
  }
  for (const stop of stops.splice(0)) {
    stop()
  }
  await tracerProvider.shutdown()
  await meterProvider.shutdown()
  context.disable()
  propagation.disable()
  trace.disable()
  metrics.disable()
})

function instrument(): void {
  const instrumentation = new KafkaInstrumentation()
  instrumentation.setTracerProvider(tracerProvider)
  instrumentation.setMeterProvider(meterProvider)
  stops.push(() => instrumentation.disable())
}

// The fake producer publishes nothing: this publishes its sends on the library's channel, as the real one does.
function publishing(clients: KafkaClients): KafkaClients {
  return {
    ...clients,
    createProducer: config => {
      const producer = clients.createProducer(config)
      const send = producer.send.bind(producer) as (options: unknown) => Promise<never>
      const published = (options: unknown): Promise<never> =>
        producerSendsChannel.tracePromise(
          () => send(options),
          createDiagnosticContext({ client: producer, options, operation: 'send' }) as never,
        )
      return Object.assign(producer, { send: published })
    },
  }
}

async function boot(
  profile: 'ot-one' | 'ot-retry' | 'ot-batch',
  options: {
    configure?: (k: KafkaBuilder) => KafkaBuilder
    broker?: FakeBrokerOptions
    backlog?: (broker: FakeBroker) => void
  } = {},
) {
  const broker = new FakeBroker(options.broker)
  options.backlog?.(broker)
  const configure = options.configure ?? (k => k)
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(publishing(broker.clients()), k => configure(k.brokers('b').wrap(traceDelivery))),
  )
  apps.push(app)
  await app.run()
  return { broker, kafkaProducer: app.container.get<KafkaProducer>(KafkaProducer) }
}

const SENT = ['00000000000000a1', '00000000000000a2', '00000000000000a3']
const sentIn = (spanID: string): Record<string, string> => ({
  traceparent: `00-0af7651916cd43dd8448eb211c80319c-${spanID}-01`,
})
// Three records in the topic before the application starts, so one call gets them all, each sent in its own span.
const batchOfThree = (broker: FakeBroker): void => {
  for (const [value, spanID] of SENT.entries()) {
    broker.produce({ topic: 'ot-b', value, headers: sentIn(spanID) })
  }
}

// --- tests -----------------------------------------------------------------------------------------------------

describe('traceDelivery', () => {
  it('gives a record a process span, a child of the span its headers carry, with its group and offset', async () => {
    instrument()
    const { broker } = await boot('ot-one')

    broker.produce({ topic: 'ot-t', value: 'v0' })
    broker.produce({ topic: 'ot-t', value: 'v1', headers: sentIn(SENT[0]!) })
    const [first, second] = await processed(2)

    expect([first!, second!].map(parentOf)).toEqual([undefined, SENT[0]])
    expect([first!, second!].map(statusOf)).toEqual(['OK', 'OK'])
    expect([first!, second!].map(span => span.attributes['messaging.consumer.group.name'])).toEqual(['ot-g', 'ot-g'])
    expect([first!, second!].map(offsetOf)).toEqual([0, 1])
  })

  it('carries the trace of a send through its record, the listener, and what the listener sends', async () => {
    instrument()
    const { broker, kafkaProducer } = await boot('ot-one')
    listen = async () => void (await kafkaProducer.send('ot-out', 'next', { headers: new Map([['source', 'app']]) }))
    const request = trace.getTracer('app').startSpan('request')

    await context.with(trace.setSpan(context.active(), request), () => kafkaProducer.send('ot-t', 'v'))
    const [process] = await processed(1)
    await broker.sentTo('ot-out', 1)

    const sends = ended.filter(span => span.kind === SpanKind.PRODUCER)
    expect(sends).toHaveLength(2)
    expect(parentOf(sends[0]!)).toBe(request.spanContext().spanId)
    expect(parentOf(process!)).toBe(sends[0]!.spanContext().spanId)
    expect(parentOf(sends[1]!)).toBe(process!.spanContext().spanId)
  })

  it('chains a record through its retry topic: its span, the forward, the span of the retry', async () => {
    instrument()
    listen = (_records, call) => {
      if (call === 1) {
        throw new ErrListener('the first attempt fails')
      }
    }
    const { broker } = await boot('ot-retry')

    broker.produce({ topic: 'ot-r', value: 'v', headers: sentIn(SENT[0]!) })
    await processed(2)

    const spanOf = (name: string): ReadableSpan => ended.find(span => span.name === name)!
    const first = spanOf('process message from ot-r')
    const forward = spanOf('send to ot-r-ot-rg-retry-0')
    expect(parentOf(first)).toBe(SENT[0])
    expect(parentOf(forward)).toBe(first.spanContext().spanId)
    expect(parentOf(spanOf('process message from ot-r-ot-rg-retry-0'))).toBe(forward.spanContext().spanId)
  })

  it('puts the key of a record on its span, and leaves out one that is null or could not be read', async () => {
    instrument()
    const { broker } = await boot('ot-one', {
      broker: { applyDeserializers: true },
      configure: k => k.deserializers({ key: bytes => JSON.parse(String(bytes)) as string, value: String as never }),
    })

    for (const key of ['"k1"', 'null', '{']) {
      broker.produce({ topic: 'ot-t', key, value: 'v' })
    }
    const spans = await processed(3)

    expect(spans.map(span => span.attributes['messaging.kafka.message.key'])).toEqual(['k1', undefined, undefined])
  })

  it('gives each record of a stream a send span under the span the stream was opened in', async () => {
    instrument()
    const { kafkaProducer } = await boot('ot-one')
    const request = trace.getTracer('app').startSpan('request')
    const stream = context.with(trace.setSpan(context.active(), request), () => kafkaProducer.asStream())

    stream.write({ topic: 'ot-t', value: 1 })
    stream.write({ topic: 'ot-t', value: 2 })
    await stream.close()

    const sends = ended.filter(span => span.kind === SpanKind.PRODUCER)
    expect(sends.map(parentOf)).toEqual([request.spanContext().spanId, request.spanContext().spanId])
    expect((await processed(2)).map(parentOf)).toEqual(sends.map(send => send.spanContext().spanId))
  })

  it('gives every record of a batch its own span and counts each, and runs the listener in the first', async () => {
    instrument()
    let inside: string | undefined
    listen = () => {
      inside = trace.getActiveSpan()?.spanContext().spanId
    }
    await boot('ot-batch', { backlog: batchOfThree })

    const spans = await processed(3)

    expect(calls).toBe(1)
    expect(spans.map(parentOf)).toEqual(SENT)
    expect(spans.map(offsetOf)).toEqual([0, 1, 2])
    expect(inside).toBe(spans[0]!.spanContext().spanId)
    expect((await points('messaging.client.consumed.messages')).map(point => point.value)).toEqual([3])
  })

  it('keeps the span of every record of a batch open until the listener is done', async () => {
    instrument()
    const started = deferred<void>()
    const held = deferred<void>()
    listen = () => {
      started.resolve()
      return held.promise
    }
    await boot('ot-batch', { backlog: batchOfThree })

    await started.promise
    await new Promise(resolve => setImmediate(resolve))
    expect(processes()).toEqual([])
    held.resolve()

    expect(await processed(3)).toHaveLength(3)
  })

  it.each([
    { profile: 'ot-one', topic: 'ot-t', count: 1, call: 'of one record with the baggage it carries', tenant: 'acme' },
    { profile: 'ot-batch', topic: 'ot-b', count: 3, call: 'of a batch with the baggage of none', tenant: undefined },
  ] as const)('runs the call $call', async ({ profile, topic, count, tenant }) => {
    instrument()
    const seen: unknown[] = []
    listen = records => seen.push([records.length, propagation.getActiveBaggage()?.getEntry('tenant')?.value])
    await boot(profile, {
      backlog: broker => {
        for (let value = 0; value < count; value++) {
          broker.produce({ topic, value, headers: { baggage: value === 0 ? 'tenant=acme' : 'tenant=other' } })
        }
      },
    })

    await processed(count)

    expect(seen).toEqual([[count, tenant]])
  })

  it('marks each failed attempt on the span of a record that succeeds in the end', async () => {
    instrument()
    listen = (_records, call) => {
      if (call < 3) {
        throw new ErrListener('cannot handle customer 42')
      }
    }
    const { broker } = await boot('ot-one', { configure: k => k.retry({ attempts: 3 }) })

    broker.produce({ topic: 'ot-t', value: 'v' })
    const [span] = await processed(1)

    expect(failuresOf(span!)).toEqual([
      ['kafka.failure', 'retry', 1, 'ErrListener'],
      ['kafka.failure', 'retry', 2, 'ErrListener'],
    ])
    expect(statusOf(span!)).toBe('OK')
  })

  it('ends the span of a record that went to recovery as failed, and counts it as failed', async () => {
    instrument()
    listen = () => {
      throw Object.assign(new ErrListener('always'), { code: 'ERR_LISTENER' })
    }
    const { broker } = await boot('ot-one', { configure: k => k.deadLetter() })

    broker.produce({ topic: 'ot-t', value: 'v' })
    const [span] = await processed(1)

    expect(failuresOf(span!)).toEqual([['kafka.failure', 'recover', 1, 'ErrListener']])
    expect(statusOf(span!)).toBe('ERROR')
    expect(span!.attributes['error.type']).toBe('ERR_LISTENER')
    expect(await broker.committedOn('ot-t', 1)).toHaveLength(1)
    const [consumed] = await points('messaging.client.consumed.messages')
    expect([consumed!.value, consumed!.attributes['error.type']]).toEqual([1, 'ERR_LISTENER'])
  })

  it.each([
    {
      when: 'its listener rejects with nothing',
      configure: (k: KafkaBuilder) => k.deadLetter(),
      fails: () => Promise.reject(),
      marks: [['kafka.failure', 'recover', 1, '_OTHER']],
    },
    {
      when: 'its listener rejects with null',
      configure: (k: KafkaBuilder) => k.deadLetter(),
      fails: () => Promise.reject(null),
      marks: [['kafka.failure', 'recover', 1, '_OTHER']],
    },
    {
      when: 'its recoverer rejects with nothing',
      configure: (k: KafkaBuilder) => k.recoverer(() => Promise.reject()),
      fails: () => Promise.reject(new ErrListener('always')),
      marks: [
        ['kafka.failure', 'recover', 1, 'ErrListener'],
        ['kafka.failure', 'recoverer', 1, '_OTHER'],
      ],
    },
    {
      // The rejection leaves the delivery, and is then no failure of any stage.
      when: 'its retry strategy lets a rejection with nothing escape',
      configure: (k: KafkaBuilder) => k.retryStrategy({ topics: () => [], dispatch: delivery => delivery.invoke() }),
      fails: () => Promise.reject(),
      marks: [],
    },
  ])('ends the span of a record as failed also when $when', async ({ configure, fails, marks }) => {
    instrument()
    listen = fails
    const { broker } = await boot('ot-one', { configure })

    broker.produce({ topic: 'ot-t', value: 'v' })
    const [span] = await processed(1)

    expect(failuresOf(span!)).toEqual(marks)
    expect(statusOf(span!)).toBe('ERROR')
  })

  it('ends the span of a record whose recovery failed as failed, with a mark for each failure', async () => {
    instrument()
    listen = () => {
      throw new ErrListener('always')
    }
    const { broker } = await boot('ot-one', {
      configure: k => k.deadLetter(),
      broker: { sendError: ({ topic }) => (topic === 'ot-t-ot-g.DLT' ? new TypeError('down') : undefined) },
    })

    broker.produce({ topic: 'ot-t', value: 'v' })
    const [span] = await processed(1)

    expect(failuresOf(span!)).toEqual([
      ['kafka.failure', 'recover', 1, 'ErrListener'],
      ['kafka.failure', 'dead-letter', 1, 'TypeError'],
    ])
    expect(statusOf(span!)).toBe('ERROR')
  })

  it('marks, and ends as failed, only the record a batch listener named', async () => {
    instrument()
    listen = (records, call) => {
      if (call === 1) {
        throw new ErrKafkaBatchRecord(1, new ErrListener(`cannot handle ${String(records[1]!.value)}`))
      }
    }
    await boot('ot-batch', { backlog: batchOfThree })

    const spans = await processed(3)

    expect(spans.map(statusOf)).toEqual(['OK', 'ERROR', 'OK'])
    expect(spans.map(failuresOf)).toEqual([[], [['kafka.failure', 'recover', 1, 'ErrListener']], []])
  })

  it('traces a record of a batch that never reaches the listener apart, and marks the failure of a later one', async () => {
    instrument()
    listen = records => {
      if (records[0]!.offset === 2n) {
        throw new ErrListener('cannot handle the last one')
      }
    }
    await boot('ot-batch', {
      broker: { applyDeserializers: true },
      configure: k => k.deserializers({ value: bytes => JSON.parse(String(bytes)) as never }),
      backlog: broker => {
        for (const [index, value] of ['0', '{', '2'].entries()) {
          broker.produce({ topic: 'ot-b', value, headers: sentIn(SENT[index]!) })
        }
      },
    })

    const spans = await processed(3)

    expect(calls).toBe(2)
    expect(spans.map(parentOf)).toEqual(SENT)
    expect(spans.map(statusOf)).toEqual(['OK', 'ERROR', 'ERROR'])
    expect(spans.map(failuresOf)).toEqual([
      [],
      [['kafka.failure', 'recover', 0, 'ErrKafkaDeserialization']],
      [['kafka.failure', 'recover', 1, 'ErrListener']],
    ])
    const consumed = await points('messaging.client.consumed.messages')
    expect(consumed.reduce((sum, point) => sum + (point.value as number), 0)).toBe(3)
  })

  it('marks every record of a batch that fails as a whole, and ends each as failed once it goes to recovery', async () => {
    instrument()
    listen = () => {
      throw new ErrListener('always')
    }
    await boot('ot-batch', { configure: k => k.retry({ attempts: 2 }), backlog: batchOfThree })

    const spans = await processed(3)

    const marks = [
      ['kafka.failure', 'retry', 1, 'ErrListener'],
      ['kafka.failure', 'recover', 2, 'ErrListener'],
    ]
    expect(spans.map(failuresOf)).toEqual([marks, marks, marks])
    expect(spans.map(statusOf)).toEqual(['ERROR', 'ERROR', 'ERROR'])
  })

  it('keeps apart the spans of two records that run at once', async () => {
    instrument()
    const both = [deferred<void>(), deferred<void>()]
    const active = new Map<bigint, string | undefined>()
    let failed = false
    listen = async ([record]) => {
      both[Number(record!.offset)]!.resolve()
      await Promise.all(both.map(({ promise }) => promise))
      active.set(record!.offset, trace.getActiveSpan()?.spanContext().spanId)
      if (record!.offset === 0n && !failed) {
        failed = true
        throw new ErrListener('the first attempt fails')
      }
    }
    const { broker } = await boot('ot-one', { configure: k => k.concurrency(2).retry({ attempts: 2 }) })

    broker.produce({ topic: 'ot-t', key: 'a', value: 'v0', headers: sentIn(SENT[0]!) })
    broker.produce({ topic: 'ot-t', key: 'b', value: 'v1', headers: sentIn(SENT[1]!) })
    const spans = await processed(2)

    expect(spans.map(parentOf)).toEqual([SENT[0], SENT[1]])
    expect(spans.map(failuresOf)).toEqual([[['kafka.failure', 'retry', 1, 'ErrListener']], []])
    expect(spans.map(span => span.spanContext().spanId)).toEqual([active.get(0n), active.get(1n)])
  })

  it('hands back what the function it was given returns, so a wrapper around it sees the outcome', async () => {
    instrument()
    const event = recordEvent('default', 'g', {
      topic: 't',
      partition: 0,
      offset: 0n,
      headers: new Map(),
    } as KafkaMessage)
    const delivery = Promise.reject(new ErrListener('the delivery failed'))

    expect(traceDelivery(event, () => delivery)).toBe(delivery)
    await expect(delivery).rejects.toBeInstanceOf(ErrListener)
    const [span] = await processed(1)
    expect(statusOf(span!)).toBe('ERROR')
  })

  it('delivers the record, and writes on no span, without a registered instrumentation', async () => {
    listen = () => {
      throw new ErrListener('always')
    }
    // The deliveries run in the context the application started in.
    const startUp = trace.getTracer('app').startSpan('start-up')
    const { broker } = await context.with(trace.setSpan(context.active(), startUp), () =>
      boot('ot-one', { configure: k => k.deadLetter() }),
    )

    broker.produce({ topic: 'ot-t', value: 'v' })
    await broker.committedOn('ot-t', 1)
    startUp.end()

    expect(calls).toBe(1)
    expect(ended.map(({ name, attributes, events }) => [name, attributes, events])).toEqual([['start-up', {}, []]])
  })

  it('throws what the function it was given throws, so the engine can report it', () => {
    instrument()
    const own = new ErrListener("the application's own wrapper failed")
    const event = recordEvent('default', 'g', {
      topic: 't',
      partition: 0,
      offset: 0n,
      headers: new Map(),
    } as KafkaMessage)
    let thrown: unknown

    try {
      traceDelivery(event, () => {
        throw own
      })
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBe(own)
  })

  it("runs a context of the application's own inside the span", async () => {
    instrument()
    const store = new AsyncLocalStorage<string>()
    const seen: unknown[] = []
    listen = () => seen.push([store.getStore(), trace.getActiveSpan()?.spanContext().spanId])
    const { broker } = await boot('ot-one', {
      configure: k => k.wrap((event, fn) => traceDelivery(event, () => store.run('own', fn))),
    })

    broker.produce({ topic: 'ot-t', value: 'v' })
    const [span] = await processed(1)

    expect(seen).toEqual([['own', span!.spanContext().spanId]])
  })
})

describe('observeLag', () => {
  // What it reads of the library's consumer; `held` are the partitions of topic `a` the group assigned to it.
  const consumer = (held: number[] = [], instance = 'orders', groupID = 'g1') => ({
    context: new KafkaClientOwner(instance, groupID) as unknown,
    closed: false,
    assignments: [{ topic: 'a', partitions: held }],
  })
  const sample = (client: object, lag: Record<string, bigint[]>): void =>
    consumerLagChannel.publish({ client, lag: new Map(Object.entries(lag)) } as never)
  // Each point as [instance, group, topic, partition, lag].
  const lags = async (): Promise<unknown[]> =>
    (await points('kafka.consumer.lag')).map(({ attributes, value }) => [
      attributes['kafka.instance'],
      attributes['messaging.consumer.group.name'],
      attributes['messaging.destination.name'],
      attributes['messaging.destination.partition.id'],
      value,
    ])
  const observe = (): void => void stops.push(observeLag(meterProvider))

  it('reports each partition a consumer reads, and none it never read', async () => {
    observe()

    sample(consumer(), { a: [3n, -1n, 0n], b: [-2n, 7n] })

    expect(await lags()).toEqual([
      ['orders', 'g1', 'a', '0', 3],
      ['orders', 'g1', 'a', '2', 0],
      ['orders', 'g1', 'b', '1', 7],
    ])
  })

  it('labels a partition with its instance, group, topic and number, and with nothing else', async () => {
    observe()

    sample(consumer([0]), { a: [3n] })

    expect((await points('kafka.consumer.lag')).map(point => point.attributes)).toEqual([
      {
        'kafka.instance': 'orders',
        'messaging.consumer.group.name': 'g1',
        'messaging.destination.name': 'a',
        'messaging.destination.partition.id': '0',
      },
    ])
  })

  it('reports 0 for a partition that moved to another process, also after it was exported', async () => {
    observe()
    const mine = consumer([0, 1])
    sample(mine, { a: [3n, 5n] })
    await lags()

    mine.assignments = [{ topic: 'a', partitions: [0] }]
    sample(mine, { a: [4n, -1n] })

    expect(await lags()).toEqual([
      ['orders', 'g1', 'a', '0', 4],
      ['orders', 'g1', 'a', '1', 0],
    ])
  })

  it('keeps the lag of a partition a consumer still holds, when a sample as a rebalance ends has none', async () => {
    observe()
    const mine = consumer([0])
    sample(mine, { a: [3n] })

    sample(mine, { a: [-1n] })

    expect(await lags()).toEqual([['orders', 'g1', 'a', '0', 3]])
  })

  it('reports a partition from the consumer that reads it, when the group has another one here', async () => {
    observe()
    const [first, second] = [consumer([0]), consumer([1])]
    sample(first, { a: [3n, -1n] })
    sample(second, { a: [-1n, 5n] })
    expect(await lags()).toEqual([
      ['orders', 'g1', 'a', '0', 3],
      ['orders', 'g1', 'a', '1', 5],
    ])

    // Partition 0 moves to the second one, which samples first.
    first.assignments = []
    second.assignments = [{ topic: 'a', partitions: [0, 1] }]
    sample(second, { a: [2n, 5n] })
    sample(first, { a: [-1n, -1n] })

    expect(await lags()).toEqual([
      ['orders', 'g1', 'a', '0', 2],
      ['orders', 'g1', 'a', '1', 5],
    ])
  })

  it('keeps the lag of a consumer that failed until the one that replaces it measures', async () => {
    observe()
    const failed = consumer([0, 1])
    sample(failed, { a: [3n, 5n] })

    failed.closed = true
    expect(await lags()).toEqual([
      ['orders', 'g1', 'a', '0', 3],
      ['orders', 'g1', 'a', '1', 5],
    ])

    // Another process got partition 1 meanwhile.
    sample(consumer([0]), { a: [9n, -1n] })
    expect(await lags()).toEqual([
      ['orders', 'g1', 'a', '0', 9],
      ['orders', 'g1', 'a', '1', 0],
    ])
  })

  it('keeps the lag of a consumer that failed while the one that replaces it has no value yet', async () => {
    observe()
    const failed = consumer([0])
    sample(failed, { a: [3n] })

    failed.closed = true
    sample(consumer([0]), { a: [-1n] })

    expect(await lags()).toEqual([['orders', 'g1', 'a', '0', 3]])
  })

  it('reports again a partition that moved to another process and came back', async () => {
    observe()
    const mine = consumer([0])
    sample(mine, { a: [3n] })
    mine.assignments = []
    sample(mine, { a: [-1n] })
    expect(await lags()).toEqual([['orders', 'g1', 'a', '0', 0]])

    mine.assignments = [{ topic: 'a', partitions: [0] }]
    sample(mine, { a: [8n] })

    expect(await lags()).toEqual([['orders', 'g1', 'a', '0', 8]])
  })

  it('keeps apart two instances that read a topic of the same name in a group of the same name', async () => {
    observe()

    sample(consumer([0], 'orders'), { a: [3n] })
    sample(consumer([0], 'legacy'), { a: [8n] })

    expect(await lags()).toEqual([
      ['orders', 'g1', 'a', '0', 3],
      ['legacy', 'g1', 'a', '0', 8],
    ])
  })

  it('keeps apart two groups that read the same partition', async () => {
    observe()

    sample(consumer([0], 'orders', 'billing'), { a: [3n] })
    sample(consumer([0], 'orders', 'shipping'), { a: [8n] })

    expect(await lags()).toEqual([
      ['orders', 'billing', 'a', '0', 3],
      ['orders', 'shipping', 'a', '0', 8],
    ])
  })

  it('leaves out a consumer no instance created', async () => {
    observe()

    sample({ context: undefined, closed: false }, { a: [3n] })

    expect(await lags()).toEqual([])
  })

  it('neither listens nor reports once stopped', async () => {
    const stop = observeLag(meterProvider)
    sample(consumer([0]), { a: [3n] })

    stop()

    expect(consumerLagChannel.hasSubscribers).toBe(false)
    expect(await lags()).toEqual([])
  })

  it('reports through the global meter provider when given none', async () => {
    metrics.setGlobalMeterProvider(meterProvider)
    stops.push(observeLag())

    sample(consumer(), { a: [3n] })

    expect(await lags()).toEqual([['orders', 'g1', 'a', '0', 3]])
  })
})
