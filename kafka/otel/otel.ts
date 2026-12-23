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
  type Context,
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
  baseMetadataChannel,
  type ClientDiagnosticEvent,
  type ConnectionDiagnosticEvent,
  connectionsConnectsChannel,
  consumerCommitsChannel,
  consumerFetchesChannel,
  consumerGroupChannel,
  type DiagnosticContext,
} from '@platformatic/kafka'

import {
  errorView,
  KAFKA_CHANNELS,
  KafkaClientOwner,
  type KafkaErrorDetail,
  type KafkaFailure,
  type KafkaHandleContext,
  type KafkaLagMessage,
  type KafkaPartitionLag,
  type KafkaRecordEvent,
  type KafkaSendContext,
  type KafkaSendRecord,
  resolveErrorDetail,
} from '../observability/observability.js'

const SCOPE = '@caffeinejs/kafka'

// The semantic conventions' duration buckets, in seconds, up to 10 seconds.
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]

// A join waits for the whole group, up to its rebalance timeout.
const REBALANCE_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120]

// What the library publishes for an operation of a client, and for a connection attempt.
type ClientEvent = DiagnosticContext<ClientDiagnosticEvent>
type ConnectEvent = DiagnosticContext<ConnectionDiagnosticEvent>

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
  /**
   * Extra attributes for a `send` span, from the send it is for. Called once, before the span starts. Each record is
   * there as given, in `send.records[n].message`: an attribute made from a key or a value leaves the process.
   * Attributes go on the span only. One this package sets itself keeps its value, and `kafka.cluster.id` is always
   * this package's. A hook that throws is reported to `diag.error`, with its error, and adds nothing.
   *
   * @example
   * instrumentKafka({ sendAttributes: send => ({ 'app.tenant': String(send.records[0]?.message.key) }) })
   */
  sendAttributes?: (send: KafkaSendContext) => Attributes | undefined
  /**
   * Extra attributes for a `process` span, from the record or the batch it is for, as {@link sendAttributes} says.
   */
  processAttributes?: (delivery: KafkaRecordEvent) => Attributes | undefined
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
 * carry. A batch listener's process span is instead a child of the active context and links to the send span of every
 * record that carries one. The send span of an `asStream()` batch is the child of the write that closed the batch and
 * links to the span of each write that gave it a record, and each record carries its write's context instead. A write
 * made while nothing subscribed to `KAFKA_CHANNELS.write`, such as before `instrumentKafka()` started, carries none,
 * and a batch it closed starts a new trace. Every failure of a record adds a `kafka.failure` event to the active
 * process span. Both spans carry `kafka.cluster.id` once a client of their instance has read it from the broker: a
 * span that ends before has none.
 *
 * Metrics: `messaging.client.operation.duration` for each send, and for each commit and fetch of a consumer
 * (`messaging.operation.name` `commit` and `fetch`); `messaging.client.sent.messages`;
 * `messaging.client.consumed.messages`; `messaging.process.duration`; `kafka.consumer.rebalance.duration` for each
 * join of a group; `kafka.client.connects` for each connection to a broker a client attempted; and, for an instance
 * that sets `lagInterval`, the `kafka.consumer.lag` gauge, one series per consumer and partition. A failed operation
 * has `error.type`. The commit, fetch, rebalance and connect metrics name their instance in `kafka.instance` and a
 * consumer's group in `messaging.consumer.group.name`; they are read from the `plt:kafka` channels of
 * `@platformatic/kafka`, and a client no Kafka instance created records nothing. Neither a record's key nor its
 * value is ever an attribute, unless `sendAttributes` or `processAttributes` returns it.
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
    description: 'Duration of a send, a commit or a fetch',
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
  const rebalanceDuration = meter.createHistogram('kafka.consumer.rebalance.duration', {
    unit: 's',
    description: 'Duration of a consumer joining its group, the assignment sync included',
    advice: { explicitBucketBoundaries: REBALANCE_BUCKETS },
  })
  const connectAttempts = meter.createCounter('kafka.client.connects', {
    unit: '{connection}',
    description: 'Connections to a broker the clients attempted',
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

  // The cluster id the clients of each instance last reported.
  const clusterIDs = new Map<string, string>()

  // `undefined`, which a span leaves out, until it is known.
  function clusterOf(instance: string): Attributes {
    return { 'kafka.cluster.id': clusterIDs.get(instance) }
  }

  // `own` and what a hook adds to it: nothing without a hook, or when it throws. `own` comes first, so a tracer that
  // limits how many attributes a span has drops the hook's before these, and again last, so its values win. What is set
  // only when the span ends (`error.type`, a cluster id learned late) finds no room once a hook filled that limit.
  function hooked<T>(own: Attributes, hook: ((input: T) => Attributes | undefined) | undefined, input: T): Attributes {
    if (hook === undefined) {
      return own
    }
    try {
      return { ...own, ...hook(input), ...own }
    } catch (error) {
      diag.error('A Kafka span attribute hook threw', error)
      return own
    }
  }

  // --- send ---------------------------------------------------------------------------------------------------

  // While subscribed, a stream keeps the context of each write, which the send span below links and propagates.
  on(KAFKA_CHANNELS.write, () => undefined)

  on<KafkaSendContext>(`tracing:${KAFKA_CHANNELS.send}:start`, ctx => {
    const topics = new Set(ctx.records.map(record => record.topic))
    const [topic] = topics
    const attributes: Attributes = {
      ...SYSTEM,
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'send',
      ...(topics.size === 1 ? { 'messaging.destination.name': topic } : {}),
      ...(ctx.records.length > 1 ? { 'messaging.batch.message_count': ctx.records.length } : {}),
      ...clusterOf(ctx.instance),
    }
    // A record a stream batched carries the context it was written in, and the send span links to it; a record
    // written before anything traced carries none. A record of a send carries the send span.
    const written = ctx.records.map((record): Context | null | undefined =>
      typeof record.written === 'function' ? record.written(() => context.active()) : record.written,
    )
    const links: Link[] = []
    const linked = new Set<string>()
    for (const given of written) {
      const writer = given === undefined || given === null ? undefined : trace.getSpanContext(given)
      if (writer !== undefined && isSpanContextValid(writer) && !linked.has(writer.spanId)) {
        linked.add(writer.spanId)
        links.push({ context: writer })
      }
    }
    // A stream batch's span is the child of the write that closed the batch, not of whatever sent it, and starts a
    // trace of its own when that write was not traced.
    const closing = written.at(-1)
    const parent = closing === undefined ? context.active() : (closing ?? ROOT_CONTEXT)
    const span = tracer.startSpan(
      topics.size === 1 ? `send ${topic}` : 'send',
      { kind: SpanKind.PRODUCER, attributes: hooked(attributes, options.sendAttributes, ctx), links },
      parent,
    )
    open.set(ctx, { span, t0: performance.now() })
    inFlight++
    const carried = trace.setSpan(context.active(), span)
    for (const [index, record] of ctx.records.entries()) {
      const given = written[index]
      if (given === undefined) {
        propagation.inject(carried, record, headerSetter)
      } else if (given !== null) {
        propagation.inject(given, record, headerSetter)
      }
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
        started.span.setAttributes(clusterOf(ctx.instance))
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
      'messaging.consumer.group.name': ctx.groupID,
      'messaging.destination.partition.id': String(ctx.partition),
      ...(batch ? { 'messaging.batch.message_count': ctx.records.length } : {}),
      ...(!batch && ctx.offset <= BigInt(Number.MAX_SAFE_INTEGER)
        ? { 'messaging.kafka.offset': Number(ctx.offset) }
        : {}),
      ...clusterOf(ctx.instance),
    }
    const span = tracer.startSpan(
      `process ${ctx.topic}`,
      { kind: SpanKind.CONSUMER, links, attributes: hooked(attributes, options.processAttributes, ctx) },
      parent,
    )
    open.set(ctx, { span, t0: performance.now() })
    inFlight++
    consumedMessages.add(ctx.records.length, {
      ...SYSTEM,
      'messaging.operation.name': 'process',
      'messaging.destination.name': ctx.topic,
      'messaging.destination.partition.id': String(ctx.partition),
      'messaging.consumer.group.name': ctx.groupID,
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
        'messaging.consumer.group.name': ctx.groupID,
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
      span.setAttributes(clusterOf(ctx.instance))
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
    { instance: string; groupID: string; consumer: string; partitions: readonly KafkaPartitionLag[] }
  >()

  on<KafkaLagMessage>(KAFKA_CHANNELS.lag, message => {
    const { instance, groupID, consumer } = message
    for (const topic of message.topics) {
      const key = JSON.stringify([instance, groupID, consumer, topic])
      const partitions = message.partitions.filter(partition => partition.topic === topic)
      if (partitions.length === 0) {
        lags.delete(key)
      } else {
        lags.set(key, { instance, groupID, consumer, partitions })
      }
    }
  })

  const observeLag: ObservableCallback = result => {
    for (const { instance, groupID, consumer, partitions } of lags.values()) {
      for (const { topic, partition, lag } of partitions) {
        result.observe(Number(lag), {
          'kafka.instance': instance,
          'kafka.consumer.id': consumer,
          'messaging.destination.name': topic,
          'messaging.destination.partition.id': String(partition),
          'messaging.consumer.group.name': groupID,
        })
      }
    }
  }
  lagGauge.addCallback(observeLag)

  // --- the library's clients ----------------------------------------------------------------------------------

  // Set only for a client an instance of this package created: any other client in the process is left out.
  const ownerOf = (context: unknown): KafkaClientOwner | undefined =>
    context instanceof KafkaClientOwner ? context : undefined

  const ownerAttributes = (owner: KafkaClientOwner): Attributes => ({
    'kafka.instance': owner.instance,
    ...(owner.groupID === undefined ? {} : { 'messaging.consumer.group.name': owner.groupID }),
  })

  // An own `error` once the operation failed.
  const errorAttributes = (event: DiagnosticContext): Attributes =>
    Object.hasOwn(event, 'error') ? { 'error.type': (errorView(event.error, 'minimal') as ErrorView).type } : {}

  // When each operation of an instance's client started.
  const operations = new WeakMap<object, number>()

  // Times the operations of one of the library's tracing channels that `accept` takes.
  function time(
    name: string,
    record: (seconds: number, attributes: Attributes) => void,
    accept: (event: ClientEvent) => boolean = () => true,
  ): void {
    on<ClientEvent>(`tracing:${name}:start`, event => {
      if (accept(event) && ownerOf(event.client.context) !== undefined) {
        operations.set(event, performance.now())
      }
    })
    const settle = (event: ClientEvent): void => {
      const t0 = operations.get(event)
      const owner = ownerOf(event.client.context)
      if (t0 === undefined || owner === undefined) {
        return
      }
      operations.delete(event)
      record((performance.now() - t0) / Second, { ...ownerAttributes(owner), ...errorAttributes(event) })
    }
    // The result is in: `asyncEnd` comes after the library's own callback, which would count as part of the operation.
    on<ClientEvent>(`tracing:${name}:asyncStart`, settle)
    // An operation that threw before it went asynchronous publishes no `asyncStart`.
    on<ClientEvent>(`tracing:${name}:end`, event => {
      if (Object.hasOwn(event, 'error')) {
        settle(event)
      }
    })
  }

  time(consumerCommitsChannel.name, (seconds, attributes) =>
    operationDuration.record(seconds, {
      ...SYSTEM,
      'messaging.operation.type': 'settle',
      'messaging.operation.name': 'commit',
      ...attributes,
    }),
  )
  time(consumerFetchesChannel.name, (seconds, attributes) =>
    operationDuration.record(seconds, {
      ...SYSTEM,
      'messaging.operation.type': 'receive',
      'messaging.operation.name': 'fetch',
      ...attributes,
    }),
  )
  // The library's join runs the join, the sync and their retries: a rebalance, as this consumer sees it.
  time(
    consumerGroupChannel.name,
    (seconds, attributes) => rebalanceDuration.record(seconds, attributes),
    event => event.operation === 'joinGroup',
  )

  const connected = (event: ConnectEvent): void => {
    const owner = ownerOf(event.connection.context)
    // The library publishes a SASL re-authentication of an open connection here too.
    if (owner !== undefined && event.operation === 'connect') {
      connectAttempts.add(1, { ...ownerAttributes(owner), ...errorAttributes(event) })
    }
  }
  on<ConnectEvent>(`tracing:${connectionsConnectsChannel.name}:asyncEnd`, connected)
  // A `connect()` on a connection already open ends here with no error, and is no attempt.
  on<ConnectEvent>(`tracing:${connectionsConnectsChannel.name}:end`, event => {
    if (Object.hasOwn(event, 'error')) {
      connected(event)
    }
  })

  on<ClientEvent>(`tracing:${baseMetadataChannel.name}:asyncEnd`, event => {
    const owner = ownerOf(event.client.context)
    const id: unknown = event.client.currentMetadata?.id
    if (owner !== undefined && typeof id === 'string' && id.length > 0) {
      clusterIDs.set(owner.instance, id)
    }
  })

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
