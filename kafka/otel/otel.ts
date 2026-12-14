import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { Second } from '@caffeinejs/std/duration'
import {
  context,
  diag,
  isSpanContextValid,
  metrics,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Exception,
  type Link,
  type MeterProvider,
  type ObservableCallback,
  type Span,
  type TextMapGetter,
  type TextMapSetter,
  type TracerProvider,
} from '@opentelemetry/api'

import {
  errorView,
  KAFKA_CHANNELS,
  type KafkaErrorDetail,
  type KafkaFailure,
  type KafkaHandleContext,
  type KafkaLagMessage,
  type KafkaPartitionLag,
  type KafkaSendContext,
  type KafkaSendRecord,
  resolveErrorDetail,
} from '../observability/observability.js'

const SCOPE = '@caffeinejs/kafka'

// The semantic conventions' duration buckets, in seconds, up to 10 seconds.
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]

const SYSTEM = { 'messaging.system': 'kafka' } as const

export interface KafkaInstrumentationOptions {
  /** Defaults to the global provider, `trace.getTracerProvider()`. */
  tracerProvider?: TracerProvider
  /** Defaults to the global provider, `metrics.getMeterProvider()`. */
  meterProvider?: MeterProvider
  /**
   * What a span keeps of a failure's error, as {@link KafkaErrorDetail} says. Default `message`; a value that is not a
   * level keeps as little as `minimal`.
   */
  errorDetail?: KafkaErrorDetail
}

// What `errorView` returns: a plain object.
interface ErrorView {
  type: string
  message?: string
  stack?: string
  cause?: ErrorView
}

// What `errorView` returns under `message` and `debug`: every view has its message.
interface DetailedView extends ErrorView {
  message: string
  cause?: DetailedView
}

const headerGetter: TextMapGetter<Map<string, Buffer | undefined>> = {
  keys: headers => [...headers.keys()],
  get: (headers, key) => headers.get(key)?.toString('utf8'),
}

const headerSetter: TextMapSetter<KafkaSendRecord> = {
  set: (record, key, value) => record.setHeader(key, value),
}

/**
 * Records spans and metrics for every Kafka instance in the process from its channels, propagates trace context
 * through record headers, and makes each record's process span active for its listeners. Needs a registered context
 * manager for that last part. Returns the function that stops it: nothing new is recorded, and a span already started
 * ends when its send or delivery settles.
 *
 * Spans: `send <topic>` (PRODUCER) around each send, its context injected into every record's headers, and
 * `process <topic>` (CONSUMER) around each record's, or each batch's, delivery, the child of the send span its headers
 * carry. A batch's span is instead a child of the active context and links to the send span of every record that
 * carries one. Every failure of a record adds a `kafka.failure` event to the active process span.
 *
 * Metrics: `messaging.client.operation.duration`, `messaging.client.sent.messages`,
 * `messaging.client.consumed.messages`, `messaging.process.duration` and, for an instance that sets `lagInterval`,
 * the `kafka.consumer.lag` gauge, one series per consumer and partition. Neither a record's key nor its value is ever
 * an attribute.
 *
 * A handler that throws is reported to `diag.error` and never reaches a record or the process.
 */
export function instrumentKafka(options: KafkaInstrumentationOptions = {}): () => void {
  const detail = resolveErrorDetail(options.errorDetail)
  const tracer = (options.tracerProvider ?? trace.getTracerProvider()).getTracer(SCOPE)
  const meter = (options.meterProvider ?? metrics.getMeterProvider()).getMeter(SCOPE)
  type Subscription = [channel: string, onMessage: (message: unknown, name: string | symbol) => void]
  const subscriptions: Subscription[] = []
  // The `asyncEnd` subscriptions: once stopped, they stay until every span started before ended.
  const endings: Subscription[] = []
  let inFlight = 0
  let stopped = false

  function on<T>(channel: string, handler: (message: T) => void, ending = false): void {
    const onMessage = (message: unknown, name: string | symbol): void => {
      // Left to `node:diagnostics_channel`, a throw would come back as an uncaught exception.
      try {
        handler(message as T)
      } catch (error) {
        diag.error(`Cannot record Kafka telemetry for "${String(name)}"`, error)
      }
    }
    subscribe(channel, onMessage)
    ;(ending ? endings : subscriptions).push([channel, onMessage])
  }

  function unsubscribeAll(list: Subscription[]): void {
    for (const [channel, onMessage] of list.splice(0)) {
      unsubscribe(channel, onMessage)
    }
  }

  // A span ended: after a stop, the last one to end takes the `asyncEnd` subscriptions with it.
  function spanEnded(): void {
    inFlight--
    if (stopped && inFlight === 0) {
      // Not while the channel publishes to them.
      queueMicrotask(() => unsubscribeAll(endings))
    }
  }

  const operationDuration = meter.createHistogram('messaging.client.operation.duration', {
    unit: 's',
    description: 'Duration of a send to Kafka',
    advice: { explicitBucketBoundaries: DURATION_BUCKETS },
  })
  const sentMessages = meter.createCounter('messaging.client.sent.messages', {
    unit: '{message}',
    description: 'Records sent to Kafka',
  })
  const consumedMessages = meter.createCounter('messaging.client.consumed.messages', {
    unit: '{message}',
    description: 'Records whose delivery to the listeners started',
  })
  const processDuration = meter.createHistogram('messaging.process.duration', {
    unit: 's',
    description: 'Duration of the delivery of one record, or one batch, to its listeners',
    advice: { explicitBucketBoundaries: DURATION_BUCKETS },
  })
  const lagGauge = meter.createObservableGauge('kafka.consumer.lag', {
    unit: '{message}',
    description: 'Records of a partition not yet read by the consumer group',
  })

  // Each send or delivery whose start was recorded: its span and when it started.
  const open = new WeakMap<object, { span: Span; t0: number }>()
  // The errors `failure` recorded on each span, so the delivery's end does not record one of them again.
  const recorded = new WeakMap<Span, unknown[]>()

  // Sets the status and `error.type` of a span for `error`, and records the exception unless `errorDetail` is
  // `minimal`. Returns the error's type.
  function fail(span: Span, error: unknown, record: boolean, setStatus: boolean): string {
    const view = errorView(error, detail) as ErrorView
    if (setStatus) {
      span.setAttribute('error.type', view.type)
      span.setStatus({ code: SpanStatusCode.ERROR, message: view.message ?? view.type })
    }
    if (record && detail !== 'minimal') {
      const detailed = view as DetailedView
      const exception: Exception = { name: detailed.type, message: detailed.message }
      if (detail === 'debug') {
        exception.stack = stackOf(detailed)
      }
      span.recordException(exception)
    }
    return view.type
  }

  // --- send ---------------------------------------------------------------------------------------------------

  on<KafkaSendContext>(`tracing:${KAFKA_CHANNELS.send}:start`, ctx => {
    const topics = new Set(ctx.records.map(record => record.topic))
    const [topic] = topics
    const attributes: Attributes = {
      ...SYSTEM,
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'send',
      ...(topics.size === 1 ? { 'messaging.destination.name': topic } : {}),
      ...(ctx.records.length > 1 ? { 'messaging.batch.message_count': ctx.records.length } : {}),
    }
    const span = tracer.startSpan(
      topics.size === 1 ? `send ${topic}` : 'send',
      { kind: SpanKind.PRODUCER, attributes },
      context.active(),
    )
    open.set(ctx, { span, t0: performance.now() })
    inFlight++
    const carried = trace.setSpan(context.active(), span)
    for (const record of ctx.records) {
      propagation.inject(carried, record, headerSetter)
    }
  })

  on<KafkaSendContext>(
    `tracing:${KAFKA_CHANNELS.send}:asyncEnd`,
    ctx => {
      const topics = new Set(ctx.records.map(record => record.topic))
      const [topic] = topics
      const attributes: Attributes = {
        ...SYSTEM,
        'messaging.operation.type': 'send',
        'messaging.operation.name': 'send',
        ...(topics.size === 1 ? { 'messaging.destination.name': topic } : {}),
      }
      const started = open.get(ctx)
      // Once stopped, only what started before the stop is recorded.
      if (stopped && started === undefined) {
        return
      }
      let errorType: string | undefined
      // An own `error` once the send rejected, whatever it rejected with, `undefined` included.
      if (Object.hasOwn(ctx, 'error')) {
        errorType =
          started === undefined
            ? (errorView(ctx.error, 'minimal') as ErrorView).type
            : fail(started.span, ctx.error, true, true)
      }
      const measured = errorType === undefined ? attributes : { ...attributes, 'error.type': errorType }
      if (started !== undefined) {
        started.span.end()
        open.delete(ctx)
        spanEnded()
        operationDuration.record((performance.now() - started.t0) / Second, measured)
      }
      sentMessages.add(ctx.records.length, measured)
    },
    true,
  )

  // --- handle -------------------------------------------------------------------------------------------------

  on<KafkaHandleContext>(`tracing:${KAFKA_CHANNELS.handle}:start`, ctx => {
    const batch = ctx.records.length > 1
    let parent = context.active()
    const links: Link[] = []
    if (batch) {
      for (const record of ctx.records) {
        const remote = trace.getSpanContext(propagation.extract(ROOT_CONTEXT, record.headers, headerGetter))
        if (remote !== undefined && isSpanContextValid(remote)) {
          links.push({ context: remote })
        }
      }
    } else {
      const extracted = propagation.extract(ROOT_CONTEXT, ctx.record.headers, headerGetter)
      const remote = trace.getSpanContext(extracted)
      if (remote !== undefined && isSpanContextValid(remote)) {
        parent = extracted
        links.push({ context: remote })
      }
    }
    const attributes: Attributes = {
      ...SYSTEM,
      'messaging.operation.type': 'process',
      'messaging.operation.name': 'process',
      'messaging.destination.name': ctx.topic,
      'messaging.consumer.group.name': ctx.groupId,
      'messaging.destination.partition.id': String(ctx.partition),
      ...(batch ? { 'messaging.batch.message_count': ctx.records.length } : {}),
      ...(!batch && ctx.offset <= BigInt(Number.MAX_SAFE_INTEGER)
        ? { 'messaging.kafka.offset': Number(ctx.offset) }
        : {}),
    }
    const span = tracer.startSpan(`process ${ctx.topic}`, { kind: SpanKind.CONSUMER, links, attributes }, parent)
    open.set(ctx, { span, t0: performance.now() })
    inFlight++
    consumedMessages.add(ctx.records.length, {
      ...SYSTEM,
      'messaging.operation.name': 'process',
      'messaging.destination.name': ctx.topic,
      'messaging.destination.partition.id': String(ctx.partition),
      'messaging.consumer.group.name': ctx.groupId,
    })
    const active = trace.setSpan(parent, span)
    ctx.wrap(fn => context.with(active, fn))
  })

  on<KafkaHandleContext>(
    `tracing:${KAFKA_CHANNELS.handle}:asyncEnd`,
    ctx => {
      const attributes: Attributes = {
        ...SYSTEM,
        'messaging.operation.name': 'process',
        'messaging.destination.name': ctx.topic,
        'messaging.consumer.group.name': ctx.groupId,
      }
      const started = open.get(ctx)
      // A delivery whose start was not recorded, after a stop or a tracer that threw, records nothing.
      if (started === undefined) {
        return
      }
      const { span, t0 } = started
      let errorType: string | undefined
      // An own `error` once the delivery rejected, whatever it rejected with, `undefined` included.
      if (Object.hasOwn(ctx, 'error')) {
        const known = recorded.get(span)?.some(error => Object.is(error, ctx.error)) === true
        errorType = fail(span, ctx.error, !known, true)
      }
      span.end()
      open.delete(ctx)
      spanEnded()
      processDuration.record(
        (performance.now() - t0) / Second,
        errorType === undefined ? attributes : { ...attributes, 'error.type': errorType },
      )
    },
    true,
  )

  // --- failure ------------------------------------------------------------------------------------------------

  on<KafkaFailure>(KAFKA_CHANNELS.failure, failure => {
    const span = trace.getActiveSpan()
    if (span === undefined) {
      return
    }
    const type = fail(span, failure.error, true, failure.stage !== 'retry')
    span.addEvent('kafka.failure', {
      'kafka.failure.stage': failure.stage,
      'kafka.failure.attempt': failure.attempt,
      'error.type': type,
    })
    if (detail !== 'minimal') {
      const errors = recorded.get(span) ?? []
      errors.push(failure.error)
      recorded.set(span, errors)
    }
  })

  // --- lag ----------------------------------------------------------------------------------------------------

  // The latest partitions of each instance, group, consumer and topic: a message replaces the points of every topic
  // it names, for the consumer that sampled.
  const lags = new Map<
    string,
    { instance: string; groupId: string; consumer: string; partitions: readonly KafkaPartitionLag[] }
  >()

  on<KafkaLagMessage>(KAFKA_CHANNELS.lag, message => {
    const { instance, groupId, consumer } = message
    for (const topic of message.topics) {
      const key = JSON.stringify([instance, groupId, consumer, topic])
      const partitions = message.partitions.filter(partition => partition.topic === topic)
      if (partitions.length === 0) {
        lags.delete(key)
      } else {
        lags.set(key, { instance, groupId, consumer, partitions })
      }
    }
  })

  const observeLag: ObservableCallback = result => {
    for (const { instance, groupId, consumer, partitions } of lags.values()) {
      for (const { topic, partition, lag } of partitions) {
        result.observe(Number(lag), {
          'kafka.instance': instance,
          'kafka.consumer.id': consumer,
          'messaging.destination.name': topic,
          'messaging.destination.partition.id': String(partition),
          'messaging.consumer.group.name': groupId,
        })
      }
    }
  }
  lagGauge.addCallback(observeLag)

  return () => {
    if (stopped) {
      return
    }
    stopped = true
    unsubscribeAll(subscriptions)
    lagGauge.removeCallback(observeLag)
    lags.clear()
    if (inFlight === 0) {
      unsubscribeAll(endings)
    }
  }
}

// The stack of an error view with each cause's stack after it, as `Caused by:` sections.
function stackOf(view: DetailedView): string {
  let stack = frameOf(view)
  for (let cause = view.cause; cause !== undefined; cause = cause.cause) {
    stack += `\nCaused by: ${frameOf(cause)}`
  }
  return stack
}

// The stack of one error view, or its type and message when it has none.
function frameOf(view: DetailedView): string {
  return view.stack ?? `${view.type}: ${view.message}`
}
