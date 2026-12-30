import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'

import { createApplication } from '@caffeinejs/application'
import { $t } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import {
  ErrKafkaAuthentication,
  ErrKafkaBatchRecord,
  ErrKafkaDeserialization,
  ErrKafkaInvalidValue,
  ErrKafkaSend,
  ErrKafkaTopicProvisioning,
  IKafkaAdmin,
  IKafkaProducer,
  Kafka,
  KafkaAdmin,
  type KafkaCompression,
  type KafkaBuilder,
  type KafkaConsumerEventPayload,
  type KafkaContext,
  KafkaHandler,
  type KafkaHeaderMapper,
  KafkaListener,
  KafkaListenerContainer,
  type KafkaMessage,
  type KafkaOutboundMessage,
  KafkaParams,
  KafkaRetry,
  KafkaProducer,
  retryTopics,
} from '@caffeinejs/kafka'
import { observeLag, traceDelivery } from '@caffeinejs/kafka/otel'
import { Hour, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { testTLS, testTLSCertificate } from '@caffeinejs/testing/tls'
import { type Attributes, context as otelContext, propagation } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { type ReadableSpan, TracerProvider } from '@opentelemetry/sdk-trace'
import {
  Admin,
  Consumer,
  COOPERATIVE_STICKY_ASSIGNOR,
  findErrorBy,
  type GroupPartitionsAssigner,
  roundRobinAssigner,
  saslPlain,
  jsonDeserializer,
  ListOffsetTimestamps,
  type Message,
  MessagesStreamModes,
  stringDeserializer,
} from '@platformatic/kafka'
import { KafkaInstrumentation } from '@platformatic/kafka-opentelemetry'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

import {
  CODEC_BITS,
  committedOffset,
  createTopics,
  deleteTopics,
  groupAssignment,
  KAFKA_BROKER,
  KAFKA_MTLS_BROKER,
  KAFKA_PROXIED_BROKER,
  KAFKA_SECURE_BROKER,
  latestOffset,
  oauthToken,
  produceRaw,
  reachable,
  readRecords,
  recordBatches,
  restartBroker,
  SASL_USERS,
  startLossyProxy,
  stopBroker,
  upBroker,
} from './internal/kafka/index.js'
import { PORTS } from './internal/settings.js'
import { required } from './internal/strict.js'

// Unique per run, so a rerun never meets what a previous one left behind; every topic name carries it, for cleanup.
const RUN = randomUUID()
const SENT = `caffeine-e2e-sent-${RUN}`
const SOURCE = `caffeine-e2e-source-${RUN}`
const ROUNDTRIP = `caffeine-e2e-delivery-roundtrip-${RUN}`
const RESTART = `caffeine-e2e-delivery-restart-${RUN}`
const MIDBATCH = `caffeine-e2e-delivery-midbatch-${RUN}`
const START = `caffeine-e2e-delivery-start-${RUN}`
const DRAIN = `caffeine-e2e-delivery-drain-${RUN}`
const PAUSE = `caffeine-e2e-delivery-pause-${RUN}`
const START_AGE = `caffeine-e2e-delivery-start-age-${RUN}`
const LINGER = `caffeine-e2e-delivery-linger-${RUN}`
const DESER = `caffeine-e2e-deser-${RUN}`
const PARTS = `caffeine-e2e-concurrency-parts-${RUN}`
const KEYS = `caffeine-e2e-concurrency-keys-${RUN}`
const SPLIT = `caffeine-e2e-concurrency-split-${RUN}`
const KEPT = `caffeine-e2e-rebalance-kept-${RUN}`
const WAITED = `caffeine-e2e-rebalance-waited-${RUN}`
const MEMBER_PAUSED = `caffeine-e2e-member-paused-${RUN}`
const MEMBER_BROKER = `caffeine-e2e-member-broker-${RUN}`
const MEMBER_BROKER_BACK = `caffeine-e2e-member-broker-back-${RUN}`
const MEMBER_BROKER_PAUSED = `caffeine-e2e-member-broker-paused-${RUN}`
const MEMBER_BROKER_REMOVED = `caffeine-e2e-member-broker-removed-${RUN}`
const MEMBER_STATIC = `caffeine-e2e-member-static-${RUN}`
const MEMBER_ROUND = `caffeine-e2e-member-round-${RUN}`
const MEMBER_ASSIGNER = `caffeine-e2e-member-assigner-${RUN}`
const PAIR_A = `caffeine-e2e-pair-a-${RUN}`
const PAIR_B = `caffeine-e2e-pair-b-${RUN}`
const PAIR_SHARED = `caffeine-e2e-pair-shared-${RUN}`
const INPLACE = `caffeine-e2e-retry-inplace-${RUN}`
const TIERS = `caffeine-e2e-retry-tiers-${RUN}`
const BYTES = `caffeine-e2e-retry-bytes-${RUN}`
const FATAL = `caffeine-e2e-retry-fatal-${RUN}`
const RECOVER = `caffeine-e2e-resilience-recover-${RUN}`
const ISOLATION = `caffeine-e2e-isolation-${RUN}`
const SECURE = `caffeine-e2e-secure-${RUN}`
const HEADERS = `caffeine-e2e-headers-${RUN}`
const HEADERS_MAPPED = `caffeine-e2e-headers-mapped-${RUN}`
const HEADERS_WRITTEN = `caffeine-e2e-headers-written-${RUN}`
const RESTRICTED = `caffeine-e2e-restricted-${RUN}`
const IDEMPOTENT = `caffeine-e2e-idempotent-${RUN}`
const LOST_ACK = `caffeine-e2e-lost-ack-${RUN}`
const LOST_ACK_CONTROL = `caffeine-e2e-lost-ack-control-${RUN}`
const LOST_ACK_PER_SEND = `caffeine-e2e-lost-ack-per-send-${RUN}`
const LOST_ACK_PER_SEND_OFF = `caffeine-e2e-lost-ack-per-send-off-${RUN}`
const STREAMED = `caffeine-e2e-streamed-${RUN}`
const NO_ACKS = `caffeine-e2e-no-acks-${RUN}`
const TRACE = `caffeine-e2e-trace-${RUN}`
const LAG = `caffeine-e2e-lag-${RUN}`
const READY = `caffeine-e2e-ready-${RUN}`
const BATCH_SIZE = `caffeine-e2e-batch-size-${RUN}`
const BATCH_PARTIAL = `caffeine-e2e-batch-partial-${RUN}`
const NO_VALUE = `caffeine-e2e-no-value-${RUN}`
const NO_VALUE_READ = `caffeine-e2e-no-value-read-${RUN}`
// Never created by the suite: the broker creates it for the send that names it.
const AUTOCREATE = `caffeine-e2e-autocreate-${RUN}`
const CODECS = ['none', 'gzip', 'snappy', 'lz4', 'zstd'] as const satisfies readonly KafkaCompression[]
const codecTopic = (codec: KafkaCompression): string => `caffeine-e2e-codec-${codec}-${RUN}`

// Profiles keep each application to its own handlers: the suite app runs `SourceConsumer`, the delivery apps
// `DeliveryConsumer`, and the start-position app that must fail `StartFailConsumer` alone.
@KafkaHandler()
@Profile('kafka-suite')
class SourceConsumer {
  @KafkaListener({ topics: SOURCE })
  @KafkaRetry(retryTopics({ attempts: 3, backoff: { type: 'fixed', delay: 200 } }))
  onEvent(): void {}
}

interface Hold {
  readonly started: Promise<void>
  release(): void
}

/**
 * What each application's `DeliveryConsumer` handled, keyed by that handler instance: two applications of one group
 * are told apart by which instance handled a record, not by when it arrived.
 */
class Recorder {
  readonly #values = new Map<object, Map<string, Array<{ value: string; partition: number | undefined }>>>()
  #waits: Array<() => boolean> = []
  readonly #holds = new Map<string, { started: PromiseWithResolvers<void>; held: PromiseWithResolvers<void> }>()

  async record(handler: object, topic: string, value: string, partition?: number): Promise<void> {
    let topics = this.#values.get(handler)
    if (topics === undefined) {
      topics = new Map()
      this.#values.set(handler, topics)
    }
    topics.set(topic, [...(topics.get(topic) ?? []), { value, partition }])
    this.#waits = this.#waits.filter(wait => !wait())

    const hold = this.#holds.get(value)
    if (hold !== undefined) {
      hold.started.resolve()
      await hold.held.promise
    }
  }

  values(handler: object, topic: string): string[] {
    return (this.#values.get(handler)?.get(topic) ?? []).map(entry => entry.value)
  }

  /** The partitions, ascending and without repeats, of the records `handler` handled on `topic` whose value is in `values`. */
  partitions(handler: object, topic: string, values: readonly string[]): number[] {
    const entries = this.#values.get(handler)?.get(topic) ?? []
    const found = entries.filter(entry => values.includes(entry.value)).map(entry => entry.partition!)
    return [...new Set(found)].sort((a, b) => a - b)
  }

  /** Resolves with what `handler` handled on `topic` once it holds `count` records. */
  received(handler: object, topic: string, count: number): Promise<string[]> {
    const { promise, resolve } = Promise.withResolvers<string[]>()
    const check = (): boolean => {
      const values = this.values(handler, topic)
      if (values.length < count) {
        return false
      }
      resolve(values)
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }

  /** Resolves once `handler` handled `value` on `topic`, whatever else it handled there. */
  includes(handler: object, topic: string, value: string): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    const check = (): boolean => {
      if (!this.values(handler, topic).includes(value)) {
        return false
      }
      resolve()
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }

  /** Resolves with the distinct values the `handlers` handled on `topic` between them once there are `count`. */
  receivedDistinct(handlers: readonly object[], topic: string, count: number): Promise<Set<string>> {
    const { promise, resolve } = Promise.withResolvers<Set<string>>()
    const check = (): boolean => {
      const values = new Set(handlers.flatMap(handler => this.values(handler, topic)))
      if (values.size < count) {
        return false
      }
      resolve(values)
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }

  /** Holds the handler that receives `value` until `release()`; `started` resolves once it has it. */
  hold(value: string, { onTestFinished }: TestContext): Hold {
    const entry = { started: Promise.withResolvers<void>(), held: Promise.withResolvers<void>() }
    this.#holds.set(value, entry)
    const release = (): void => {
      this.#holds.delete(value)
      entry.held.resolve()
    }
    // Released on a failure or a timeout too, so a held handler never blocks the close that follows.
    onTestFinished(release)
    return { started: entry.started.promise, release }
  }
}

const recorder = new Recorder()

@KafkaHandler()
@Profile('kafka-delivery')
class DeliveryConsumer {
  @KafkaListener({ topics: [ROUNDTRIP, RESTART, MIDBATCH, START, DRAIN, PAUSE, START_AGE, LINGER] })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string)
  }
}

@KafkaHandler()
@Profile('kafka-start-fail')
class StartFailConsumer {
  @KafkaListener({ topics: START })
  onRecord(): void {}
}

// Counts what its listener ran for: a record the deserializer rejects must never reach it.
let deserListenerRuns = 0

@KafkaHandler()
@Profile('kafka-deser')
class DeserConsumer {
  @KafkaListener({ topics: DESER })
  onRecord(): void {
    deserListenerRuns++
  }
}

// Collects values, and resolves `all` with them once `last` is one of them.
function valuesUntil(last: unknown) {
  const values: unknown[] = []
  const { promise: all, resolve } = Promise.withResolvers<unknown[]>()
  const add = (value: unknown): void => {
    values.push(value)
    if (value === last) {
      resolve(values)
    }
  }
  return { add, all }
}

// Each listener reads the whole topic, in a group of its own.
@KafkaHandler()
@Profile('kafka-no-value')
class NoValueConsumer {
  readonly unchecked = valuesUntil(1)
  readonly refusing = valuesUntil(1)
  readonly accepting = valuesUntil(1)

  @KafkaListener({ topics: NO_VALUE_READ, groupID: `caffeine-e2e-no-value-unchecked-${RUN}` })
  @KafkaParams(k => [k.context()])
  onUnchecked(ctx: KafkaContext): void {
    this.unchecked.add(ctx.value)
  }

  @KafkaListener({
    topics: NO_VALUE_READ,
    groupID: `caffeine-e2e-no-value-refusing-${RUN}`,
    schema: { value: $t.Integer() },
  })
  @KafkaParams(k => [k.context()])
  onRefusing(ctx: KafkaContext): void {
    this.refusing.add(ctx.value)
  }

  @KafkaListener({
    topics: NO_VALUE_READ,
    groupID: `caffeine-e2e-no-value-accepting-${RUN}`,
    schema: { value: $t.Integer(), tombstones: true },
  })
  @KafkaParams(k => [k.context()])
  onAccepting(ctx: KafkaContext): void {
    this.accepting.add(ctx.value)
  }
}

@KafkaHandler()
@Profile('kafka-parts')
class PartsConsumer {
  @KafkaListener({ topics: PARTS })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-keys')
class KeysConsumer {
  @KafkaListener({ topics: KEYS })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-split')
class SplitConsumer {
  @KafkaListener({ topics: SPLIT })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-kept')
class KeptConsumer {
  @KafkaListener({ topics: KEPT })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-waited')
class WaitedConsumer {
  @KafkaListener({ topics: WAITED })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-paused')
class MemberPausedConsumer {
  @KafkaListener({ topics: MEMBER_PAUSED })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-broker')
class MemberBrokerConsumer {
  @KafkaListener({ topics: MEMBER_BROKER })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-broker-back')
class MemberBrokerBackConsumer {
  @KafkaListener({ topics: MEMBER_BROKER_BACK, maxBuffered: 1 })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-broker-paused')
class MemberBrokerPausedConsumer {
  @KafkaListener({ topics: MEMBER_BROKER_PAUSED })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-broker-removed')
class MemberBrokerRemovedConsumer {
  @KafkaListener({ topics: MEMBER_BROKER_REMOVED })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-static')
class MemberStaticConsumer {
  @KafkaListener({ topics: MEMBER_STATIC })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-round')
class MemberRoundConsumer {
  @KafkaListener({ topics: MEMBER_ROUND })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-member-assigner')
class MemberAssignerConsumer {
  @KafkaListener({ topics: MEMBER_ASSIGNER })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

// Two listeners of one group on two topics, one with deserializers of its own.
@KafkaHandler()
@Profile('kafka-pair-topics')
class PairTopicA {
  @KafkaListener({ topics: PAIR_A })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, String(ctx.value), ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-pair-topics')
class PairTopicB {
  @KafkaListener({ topics: PAIR_B, deserializers: { value: stringDeserializer } })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, String(ctx.value), ctx.partition)
  }
}

// Two listeners of one group on one topic.
@KafkaHandler()
@Profile('kafka-pair-shared')
class PairSharedA {
  @KafkaListener({ topics: PAIR_SHARED })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, String(ctx.value), ctx.partition)
  }
}

@KafkaHandler()
@Profile('kafka-pair-shared')
class PairSharedB {
  @KafkaListener({ topics: PAIR_SHARED })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, String(ctx.value), ctx.partition)
  }
}

// Fails its first two attempts of every record, retrying in place.
@KafkaHandler()
@Profile('kafka-inplace')
class InPlaceConsumer {
  @KafkaListener({ topics: INPLACE })
  @KafkaRetry({ attempts: 3, backoff: { type: 'fixed', delay: 100 } })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.sourceTopic, `${ctx.value}#${ctx.attempt}`, ctx.partition)
    if (ctx.attempt < 3) {
      throw new Error('not yet')
    }
  }
}

// `slow` fails its first two attempts, `fast` its first; each handled attempt is recorded as `<value>#<attempt>`.
@KafkaHandler()
@Profile('kafka-tiers')
class TiersConsumer {
  @KafkaListener({ topics: TIERS })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.sourceTopic, `${ctx.value}#${ctx.attempt}`, ctx.partition)
    if (ctx.attempt < (ctx.value === 'slow' ? 3 : 2)) {
      throw new Error('not yet')
    }
  }
}

class ErrBoom extends Error {
  override readonly name = 'ErrBoom'
}

class ErrFatal extends Error {
  override readonly name = 'ErrFatal'
}

// The record `{ "v" :  "bad" }` always fails; every other record is handled.
@KafkaHandler()
@Profile('kafka-bytes')
class BytesConsumer {
  @KafkaListener({ topics: BYTES })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    const bad = (ctx.value as { v?: string }).v === 'bad'
    await recorder.record(this, ctx.sourceTopic, bad ? 'bad' : (ctx.value as string), ctx.partition)
    if (bad) {
      throw new ErrBoom('bad record')
    }
  }
}

@KafkaHandler()
@Profile('kafka-fatal')
class FatalConsumer {
  @KafkaListener({ topics: FATAL })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.sourceTopic, ctx.value as string, ctx.partition)
    throw new ErrFatal('never retried')
  }
}

@KafkaHandler()
@Profile('kafka-recover')
class RecoverConsumer {
  @KafkaListener({ topics: RECOVER })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string, ctx.partition)
  }
}

// Two named instances on one topic, each in its own group; only the audit one dead-letters what it fails on. Each
// records the key with the value, and the audit producer writes its keys with a prefix, so a send through the wrong
// instance's producer shows.
@KafkaHandler({ instance: 'orders' })
@Profile('kafka-isolation')
class OrdersConsumer {
  @KafkaListener({ topics: ISOLATION })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, `${ctx.key}/${ctx.value as string}`)
  }
}

@KafkaHandler({ instance: 'audit' })
@Profile('kafka-isolation')
class AuditConsumer {
  @KafkaListener({ topics: ISOLATION })
  @KafkaParams(k => [k.context()])
  async onRecord(ctx: KafkaContext): Promise<void> {
    await recorder.record(this, ctx.topic, `${ctx.key}/${ctx.value as string}`)
    if (ctx.value === 'poison') {
      throw new Error('poison')
    }
  }
}

// Connects over SASL or mutual TLS; each test sets the listener and credentials.
@KafkaHandler()
@Profile('kafka-secure')
class SecureConsumer {
  @KafkaListener({ topics: SECURE })
  @KafkaParams(k => [k.value()])
  onRecord(value: unknown): Promise<void> {
    return recorder.record(this, SECURE, String(value))
  }
}

// Fails the first attempt, so the headers are read again from the retry topic the record was forwarded to.
@KafkaHandler()
@Profile('kafka-headers')
class HeaderConsumer {
  @KafkaListener({ topics: HEADERS })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 * Millisecond } }))
  @KafkaParams(k => [k.headerBytes('x-bin'), k.header('x-text'), k.context()])
  async onRecord(bytes: Buffer | undefined, text: string | undefined, ctx: KafkaContext): Promise<void> {
    if (ctx.attempt === 1) {
      throw new Error('read the headers again from the retry topic')
    }
    // The record arrives on the retry topic: it is recorded under its source topic.
    await recorder.record(this, HEADERS, `${bytes?.toString('hex')}|${text}`)
  }
}

interface Tenant {
  id: string
}

// Reads and writes headers as an application that names their Java types in a header of their own does.
const HEADER_TYPES = 'spring_json_header_types'
const typedHeaders: KafkaHeaderMapper<Tenant | string | Buffer> = {
  read: headers => {
    const types = JSON.parse(headers.get(HEADER_TYPES)?.toString() ?? '{}') as Record<string, string>
    return new Map(
      [...headers].map(([name, bytes]): [string, Tenant | string | Buffer | undefined] => {
        if (types[name] === undefined || bytes === undefined) {
          return [name, bytes]
        }
        const text = bytes.toString()
        return [name, types[name] === 'java.lang.String' ? text : (JSON.parse(text) as Tenant)]
      }),
    )
  },
  write: headers =>
    new Map([
      ...[...headers].map(([name, value]): [string, string] => [name, JSON.stringify(value)]),
      [HEADER_TYPES, JSON.stringify(Object.fromEntries([...headers.keys()].map(n => [n, 'java.util.LinkedHashMap'])))],
    ]),
}

// Fails the first attempt, as `HeaderConsumer` does.
@KafkaHandler()
@Profile('kafka-headers-mapped')
class MappedHeaderConsumer {
  @KafkaListener({ topics: HEADERS_MAPPED })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 * Millisecond } }))
  @KafkaParams(k => [k.header('tenant'), k.header('source'), k.headerBytes('x-bin'), k.context()])
  async onRecord(tenant: Tenant, source: string, bytes: Buffer | undefined, ctx: KafkaContext): Promise<void> {
    if (ctx.attempt === 1) {
      throw new Error('read the headers again from the retry topic')
    }
    await recorder.record(this, HEADERS_MAPPED, `${tenant.id}|${source}|${bytes?.toString('hex')}`)
  }
}

@KafkaHandler()
@Profile('kafka-trace')
class TraceConsumer {
  @KafkaListener({ topics: TRACE })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string)
  }
}

@KafkaHandler()
@Profile('kafka-lag')
class LagConsumer {
  @KafkaListener({ topics: LAG })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return recorder.record(this, ctx.topic, ctx.value as string)
  }
}

@KafkaHandler()
@Profile('kafka-ready')
class ReadyConsumer {
  @KafkaListener({ topics: READY })
  onRecord(): void {}
}

// Keeps the size of each call; its records go to the recorder one by one.
@KafkaHandler()
@Profile('kafka-batch-size')
class BatchSizeConsumer {
  readonly sizes: number[] = []

  @KafkaListener({ topics: BATCH_SIZE, batch: 10 })
  async onBatch(messages: KafkaMessage[]): Promise<void> {
    this.sizes.push(messages.length)
    for (const message of messages) {
      await recorder.record(this, BATCH_SIZE, message.value as string)
    }
  }
}

// Fails the record at offset 2 and stays in its backoff until the engine stops.
@KafkaHandler()
@Profile('kafka-batch-failing')
class BatchFailingConsumer {
  @KafkaListener({ topics: BATCH_PARTIAL, batch: 10 })
  @KafkaRetry({ attempts: 2, backoff: { type: 'fixed', delay: 30 * Second } })
  async onBatch(messages: KafkaMessage[]): Promise<void> {
    for (const [index, message] of messages.entries()) {
      await recorder.record(this, BATCH_PARTIAL, message.value as string)
      if (message.offset === 2n) {
        throw new ErrKafkaBatchRecord(index, new ErrBoom('not yet'))
      }
    }
  }
}

// Takes over the group of the failing consumer.
@KafkaHandler()
@Profile('kafka-batch-replay')
class BatchReplayConsumer {
  @KafkaListener({ topics: BATCH_PARTIAL, batch: 10 })
  async onBatch(messages: KafkaMessage[]): Promise<void> {
    for (const message of messages) {
      await recorder.record(this, BATCH_PARTIAL, message.value as string)
    }
  }
}

// Its retry topics need a Create the restricted user does not have.
@KafkaHandler()
@Profile('kafka-restricted')
class RestrictedConsumer {
  @KafkaListener({ topics: RESTRICTED })
  @KafkaRetry(retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 * Millisecond } }))
  onRecord(): void {}
}

const up = required('kafka', await reachable(KAFKA_BROKER))

describe.skipIf(!up)('kafka', () => {
  const app = createApplication({ profiles: ['kafka-suite'] }).install(
    Kafka(k => k.brokers(KAFKA_BROKER).clientID('caffeine-e2e').groupID(`caffeine-e2e-${RUN}`)),
  )

  beforeAll(async () => {
    await createTopics([SENT], 1)
    await createTopics([SOURCE], 3)
    await createTopics([ROUNDTRIP, RESTART, MIDBATCH, START, DRAIN, PAUSE, START_AGE, LINGER, DESER], 1)
    await createTopics([PARTS, KEPT, WAITED, MEMBER_PAUSED, MEMBER_STATIC, MEMBER_ROUND, MEMBER_ASSIGNER], 2)
    await createTopics([MEMBER_BROKER, MEMBER_BROKER_BACK, MEMBER_BROKER_PAUSED, MEMBER_BROKER_REMOVED], 2)
    await createTopics([SPLIT], 4)
    await createTopics([PAIR_A, PAIR_B, PAIR_SHARED], 2)
    await createTopics([KEYS, INPLACE, TIERS, BYTES, FATAL, RECOVER, ISOLATION], 1)
    await createTopics(
      [
        SECURE,
        HEADERS,
        HEADERS_MAPPED,
        HEADERS_WRITTEN,
        RESTRICTED,
        IDEMPOTENT,
        LOST_ACK,
        LOST_ACK_CONTROL,
        LOST_ACK_PER_SEND,
        LOST_ACK_PER_SEND_OFF,
        STREAMED,
        NO_ACKS,
        NO_VALUE,
        NO_VALUE_READ,
        ...CODECS.map(codecTopic),
      ],
      1,
    )
    await createTopics([TRACE, LAG, READY, BATCH_SIZE, BATCH_PARTIAL], 1)
    await app.run()
  })

  afterAll(async () => {
    try {
      await app.close()
    } finally {
      await deleteTopics(RUN)
    }
  })

  const send = async (topic: string, ...values: string[]): Promise<void> => {
    await app.container.get<KafkaProducer>(KafkaProducer).sendBatch(values.map(value => ({ topic, value })))
  }

  const sendMessages = async (messages: KafkaOutboundMessage[]): Promise<void> => {
    await app.container.get<KafkaProducer>(KafkaProducer).sendBatch(messages)
  }

  // A delivery application in its own group, closed when the test finishes.
  async function startDelivery(
    { onTestFinished }: TestContext,
    group: string,
    configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
    profile = 'kafka-delivery',
  ) {
    const delivery = createApplication({ profiles: [profile] }).install(
      Kafka(k => configure(k.brokers(KAFKA_BROKER).clientID('caffeine-e2e').groupID(group))),
    )
    onTestFinished(() => delivery.close())
    await delivery.run()
    return {
      app: delivery,
      handler: profile === 'kafka-delivery' ? delivery.container.get(DeliveryConsumer) : undefined,
      engine: delivery.container.get(KafkaListenerContainer),
    }
  }

  // Calls `onRead` with each value a consumer reads off the wire, handled or not.
  const observing = (onRead: (value: string) => void) => ({
    value: (data?: Buffer): unknown => {
      const value = jsonDeserializer(data) as string
      onRead(value)
      return value
    },
  })

  // Resolves once `group` has `members` members, each owning a partition, that own `partitions` between them. Checks
  // again at each join `engine` sees, and rejects when `deadline` aborts.
  async function assigned(
    engine: KafkaListenerContainer,
    group: string,
    members: number,
    partitions: readonly number[],
    deadline: AbortSignal,
  ): Promise<void> {
    const wanted = [...partitions].sort((a, b) => a - b).join()
    // One promise per join: a join between two checks resolves the promise the next check already holds.
    let joined = Promise.withResolvers<void>()
    const onJoin = (): void => {
      const { resolve } = joined
      joined = Promise.withResolvers<void>()
      resolve()
    }
    engine.on('consumer:group:join', onJoin)
    try {
      for (;;) {
        const event = joined.promise
        const owned = await groupAssignment(group)
        const all = [...owned.values()].flat().sort((a, b) => a - b)
        if (owned.size === members && [...owned.values()].every(own => own.length > 0) && all.join() === wanted) {
          return
        }
        // Fails the test past the deadline; each wait removes its own listener when the join comes first.
        deadline.throwIfAborted()
        const expired = Promise.withResolvers<void>()
        const onExpired = (): void => expired.resolve()
        deadline.addEventListener('abort', onExpired, { once: true })
        try {
          await Promise.race([event, expired.promise])
        } finally {
          deadline.removeEventListener('abort', onExpired)
        }
      }
    } finally {
      engine.off('consumer:group:join', onJoin)
    }
  }

  it('writes what KafkaProducer sends with its key, value and headers', async ({ onTestFinished, signal }) => {
    const result = await app.container
      .get<KafkaProducer>(KafkaProducer)
      .send(SENT, { order: 42 }, { key: 'k1', headers: { 'x-trace': 't1' } })
    // A send that outlives the timeout must not open a consumer the next test would inherit.
    signal.throwIfAborted()

    const consumer = new Consumer({
      clientId: 'caffeine-e2e-read',
      groupId: `caffeine-e2e-read-${RUN}`,
      bootstrapBrokers: [KAFKA_BROKER],
      deserializers: {
        key: stringDeserializer,
        value: jsonDeserializer,
        headerKey: stringDeserializer,
        headerValue: stringDeserializer,
      },
    })

    // Runs on a timeout too, which never unwinds a read still waiting for its first record.
    onTestFinished(() => consumer.close(true))

    let received: Message<string | undefined, unknown, string | undefined, string | undefined> | undefined
    const stream = await consumer.consume({ topics: [SENT], mode: MessagesStreamModes.EARLIEST, autocommit: false })
    for await (const message of stream) {
      received = message
      break
    }

    expect(received?.key).toBe('k1')
    expect(received?.value).toEqual({ order: 42 })
    expect(received?.headers.get('x-trace')).toBe('t1')
    expect(received?.partition).toBe(0)
    expect(result).toEqual({ offsets: [{ topic: SENT, partition: received!.partition, offset: received!.offset }] })
  })

  it("creates retry topics with the source topic's partition count at startup", async () => {
    const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })

    try {
      const { topics } = await admin.metadata({
        topics: [`${SOURCE}-caffeine-e2e-${RUN}-retry-0`, `${SOURCE}-caffeine-e2e-${RUN}-retry-1`],
      })

      expect(topics.get(`${SOURCE}-caffeine-e2e-${RUN}-retry-0`)?.partitionsCount).toBe(3)
      expect(topics.get(`${SOURCE}-caffeine-e2e-${RUN}-retry-1`)?.partitionsCount).toBe(3)
    } finally {
      await admin.close()
    }
  })

  describe('delivery', () => {
    it('hands a listener what was produced', async context => {
      const { handler } = await startDelivery(context, `caffeine-e2e-roundtrip-${RUN}`)

      await send(ROUNDTRIP, 'r1', 'r2', 'r3')

      expect(await recorder.received(handler!, ROUNDTRIP, 3)).toEqual(['r1', 'r2', 'r3'])
    })

    it('resumes from the committed offset after a restart', async context => {
      const group = `caffeine-e2e-restart-${RUN}`
      const first = await startDelivery(context, group)
      await send(RESTART, 'b1', 'b2')
      await recorder.received(first.handler!, RESTART, 2)
      await first.app.close()

      expect(await committedOffset(group, RESTART)).toBe(2n)

      await send(RESTART, 'b3', 'b4')
      const second = await startDelivery(context, group)

      expect(await recorder.received(second.handler!, RESTART, 2)).toEqual(['b3', 'b4'])
      expect(recorder.values(first.handler!, RESTART)).toEqual(['b1', 'b2'])
    })

    it('loses nothing when a consumer stops in the middle of a batch', async context => {
      const group = `caffeine-e2e-midbatch-${RUN}`
      const first = await startDelivery(context, group)
      const hold = recorder.hold('c2', context)

      await send(MIDBATCH, 'c1', 'c2', 'c3', 'c4')
      await hold.started
      const stopping = first.engine.stop()
      hold.release()
      await stopping

      expect(recorder.values(first.handler!, MIDBATCH)).toEqual(['c1', 'c2'])
      expect(await committedOffset(group, MIDBATCH)).toBe(2n)

      const second = await startDelivery(context, group)
      expect(await recorder.received(second.handler!, MIDBATCH, 2)).toEqual(['c3', 'c4'])
    })

    it("honours a new group's configured start position", async context => {
      await send(START, 'f1', 'f2')

      const earliest = await startDelivery(context, `caffeine-e2e-start-${RUN}`)
      expect(await recorder.received(earliest.handler!, START, 2)).toEqual(['f1', 'f2'])

      const failGroup = `caffeine-e2e-start-fail-${RUN}`
      const failing = await startDelivery(context, failGroup, k => k.fallbackMode('fail'), 'kafka-start-fail')
      // The error recurs on every backoff, so waiting for the next one cannot miss it.
      const { promise: failed, resolve } = Promise.withResolvers<unknown>()
      failing.engine.on('error', payload => resolve(payload.error))

      expect(((await failed) as Error).message).toBe(
        `Topic ${START} has no committed offset on partition 0 for group ${failGroup}.`,
      )
      expect(failing.engine.status()).toBe('failed')
    })

    it('starts a new group at the first record not older than the fallback duration', async context => {
      await sendMessages([
        { topic: START_AGE, value: 'old', timestamp: BigInt(Date.now() - 2 * Hour) },
        { topic: START_AGE, value: 'recent', timestamp: BigInt(Date.now() - 10 * Minute) },
      ])

      const { handler } = await startDelivery(context, `caffeine-e2e-start-age-${RUN}`, k =>
        k.fallbackMode('duration', 1 * Hour),
      )
      await send(START_AGE, 'new')

      expect(await recorder.received(handler!, START_AGE, 2)).toEqual(['recent', 'new'])
    })

    it('holds commits for commitLinger, and commits what waits when it stops', async context => {
      const group = `caffeine-e2e-linger-${RUN}`
      const { handler, engine } = await startDelivery(context, group, k =>
        k.consumer({ commitLinger: 1 * Hour }).drainTimeout(1 * Second),
      )

      await send(LINGER, 'l1', 'l2', 'l3')
      await recorder.received(handler!, LINGER, 3)
      expect(await committedOffset(group, LINGER)).toBe(-1n)

      await engine.stop()

      expect(await committedOffset(group, LINGER)).toBe(3n)
    })

    it('drains an in-flight record when the application closes, and commits it', async context => {
      const group = `caffeine-e2e-drain-${RUN}`
      const { app: delivery, handler, engine } = await startDelivery(context, group)
      const hold = recorder.hold('d1', context)

      await send(DRAIN, 'd1')
      await hold.started
      // Held in the handler: nothing is committed yet, so the commit below is the drain's.
      expect(await committedOffset(group, DRAIN)).toBe(-1n)

      // Released only once the application's shutdown has reached the engine, so the drain is what lets it finish.
      const reached = Promise.withResolvers<void>()
      const stop = engine.stop.bind(engine)
      engine.stop = () => {
        const stopping = stop()
        reached.resolve()
        return stopping
      }
      const closing = delivery.close()
      await reached.promise
      hold.release()
      await closing

      expect(recorder.values(handler!, DRAIN)).toEqual(['d1'])
      expect(await committedOffset(group, DRAIN)).toBe(1n)
    })
  })

  describe('concurrency', () => {
    it('runs records of different partitions at once', async context => {
      await startDelivery(context, `caffeine-e2e-parts-${RUN}`, k => k, 'kafka-parts')
      const p0 = recorder.hold('p0', context)
      const p1 = recorder.hold('p1', context)

      await sendMessages([
        { topic: PARTS, value: 'p0', partition: 0 },
        { topic: PARTS, value: 'p1', partition: 1 },
      ])
      await Promise.all([p0.started, p1.started])

      p0.release()
      p1.release()
    })

    it('keeps one key in order at concurrency 4', async context => {
      const { app: keyed } = await startDelivery(
        context,
        `caffeine-e2e-keys-${RUN}`,
        k => k.concurrency(4),
        'kafka-keys',
      )
      const held = recorder.hold('k1-0', context)
      const handler = keyed.container.get(KeysConsumer)
      const byKey = (key: string): string[] => recorder.values(handler, KEYS).filter(value => value.startsWith(key))

      await sendMessages([
        { topic: KEYS, key: 'k1', value: 'k1-0' },
        { topic: KEYS, key: 'k2', value: 'k2-0' },
        { topic: KEYS, key: 'k1', value: 'k1-1' },
        { topic: KEYS, key: 'k2', value: 'k2-1' },
      ])
      await recorder.received(handler, KEYS, 3)

      expect(byKey('k2')).toEqual(['k2-0', 'k2-1'])
      expect(byKey('k1')).toEqual(['k1-0'])

      held.release()
      await recorder.received(handler, KEYS, 4)

      expect(byKey('k1')).toEqual(['k1-0', 'k1-1'])
    })

    it('splits partitions with a second instance and loses nothing', { timeout: 90_000 }, async context => {
      const group = `caffeine-e2e-split-${RUN}`
      const batch = (prefix: string): KafkaOutboundMessage[] =>
        [0, 1, 2, 3].flatMap(partition =>
          [0, 1].map(index => ({ topic: SPLIT, value: `${prefix}${partition}-${index}`, partition })),
        )
      const first = await startDelivery(context, group, k => k, 'kafka-split')
      const firstHandler = first.app.container.get(SplitConsumer)

      await sendMessages(batch('a'))
      await recorder.received(firstHandler, SPLIT, 8)

      const split = assigned(first.engine, group, 2, [0, 1, 2, 3], AbortSignal.timeout(60_000))
      const second = await startDelivery(context, group, k => k, 'kafka-split')
      const secondHandler = second.app.container.get(SplitConsumer)
      await split

      const later = batch('b')
      await sendMessages(later)
      const everything = [...batch('a'), ...later].map(message => message.value as string)
      const handled = await recorder.receivedDistinct([firstHandler, secondHandler], SPLIT, 16)
      const secondValues = later.map(message => message.value as string)
      const byFirst = recorder.partitions(firstHandler, SPLIT, secondValues)
      const bySecond = recorder.partitions(secondHandler, SPLIT, secondValues)

      expect([...handled].sort()).toEqual([...everything].sort())
      expect(byFirst).not.toEqual([])
      expect(bySecond).not.toEqual([])
      expect(byFirst.filter(partition => bySecond.includes(partition))).toEqual([])
    })
  })

  describe('rebalance', { timeout: 90_000 }, () => {
    it('reads a partition it keeps on from its position, with keepPositionsOnRebalance', async context => {
      const group = `caffeine-e2e-kept-${RUN}`
      // Every value the first application reads off the wire: a record fetched again shows twice.
      const read: string[] = []
      const first = await startDelivery(
        context,
        group,
        k =>
          k.consumer({ keepPositionsOnRebalance: true }).deserializers({
            value: data => {
              const value = jsonDeserializer(data) as string
              read.push(value)
              return value
            },
          }),
        'kafka-kept',
      )
      const firstHandler = first.app.container.get(KeptConsumer)

      // A partition without a commit keeps its position anyway.
      await sendMessages([0, 1].map(partition => ({ topic: KEPT, value: `k${partition}-first`, partition })))
      await expect.poll(() => committedOffset(group, KEPT, [0, 1]), { timeout: 10_000, interval: 100 }).toBe(2n)

      const holds = [recorder.hold('k0', context), recorder.hold('k1', context)]
      await sendMessages([0, 1].map(partition => ({ topic: KEPT, value: `k${partition}`, partition })))
      await Promise.all(holds.map(hold => hold.started))

      const split = assigned(first.engine, group, 2, [0, 1], AbortSignal.timeout(60_000))
      const [second] = await Promise.all([startDelivery(context, group, k => k, 'kafka-kept'), split])
      const secondHandler = second.app.container.get(KeptConsumer)
      for (const hold of holds) {
        hold.release()
      }

      const next = [0, 1].map(partition => ({ topic: KEPT, value: `k${partition}-next`, partition }))
      await sendMessages(next)
      await recorder.receivedDistinct([firstHandler, secondHandler], KEPT, 6)

      const kept = recorder.partitions(
        firstHandler,
        KEPT,
        next.map(message => message.value),
      )
      expect(kept).toHaveLength(1)
      // Fetched again, it would have come before the partition's next record.
      expect(read.filter(value => value === `k${kept[0]}`)).toHaveLength(1)
    })

    it('hands a partition over only once the records read from it are committed, with waitForPendingCommitsOnRebalance', async context => {
      const group = `caffeine-e2e-waited-${RUN}`
      const wait = (k: KafkaBuilder): KafkaBuilder => k.consumer({ waitForPendingCommitsOnRebalance: true })
      const first = await startDelivery(context, group, wait, 'kafka-waited')
      const firstHandler = first.app.container.get(WaitedConsumer)

      const holds = [recorder.hold('w0', context), recorder.hold('w1', context)]
      await sendMessages([0, 1].map(partition => ({ topic: WAITED, value: `w${partition}`, partition })))
      await Promise.all(holds.map(hold => hold.started))

      const rebalancing = Promise.withResolvers<void>()
      first.engine.on('consumer:group:rebalance', () => rebalancing.resolve())
      // Not awaited yet: it joins the group only once the first application lets its records go.
      const starting = startDelivery(context, group, wait, 'kafka-waited')
      // A second application that fails to start fails the test here.
      await Promise.race([rebalancing.promise, starting])
      for (const hold of holds) {
        hold.release()
      }
      const second = await starting
      const secondHandler = second.app.container.get(WaitedConsumer)
      await assigned(first.engine, group, 2, [0, 1], AbortSignal.timeout(60_000))

      await sendMessages([0, 1].map(partition => ({ topic: WAITED, value: `w${partition}-next`, partition })))
      await recorder.receivedDistinct([firstHandler, secondHandler], WAITED, 4)

      expect([...recorder.values(firstHandler, WAITED), ...recorder.values(secondHandler, WAITED)].sort()).toEqual([
        'w0',
        'w0-next',
        'w1',
        'w1-next',
      ])
    })
  })

  describe('group membership', { timeout: 90_000 }, () => {
    const cooperative = { protocols: [{ name: COOPERATIVE_STICKY_ASSIGNOR, version: 3 }] }

    it('keeps a paused group paused through a cooperative rebalance', async context => {
      const group = `caffeine-e2e-member-paused-${RUN}`
      const read: string[] = []
      const first = await startDelivery(
        context,
        group,
        k => k.consumer(cooperative).deserializers(observing(value => read.push(value))),
        'kafka-member-paused',
      )
      const firstHandler = first.app.container.get(MemberPausedConsumer)
      first.engine.pause(group)

      const split = assigned(first.engine, group, 2, [0, 1], AbortSignal.timeout(60_000))
      const [second] = await Promise.all([
        startDelivery(context, group, k => k.consumer(cooperative), 'kafka-member-paused'),
        split,
      ])
      const secondHandler = second.app.container.get(MemberPausedConsumer)

      // Catches a resumed stream that reads before the second application handled two rounds. That the stream is paused
      // again at the rebalance itself is pinned in pause_resume.test.ts.
      for (const round of [1, 2]) {
        await sendMessages(
          [0, 1].map(partition => ({ topic: MEMBER_PAUSED, value: `p${partition}-${round}`, partition })),
        )
        await recorder.received(secondHandler, MEMBER_PAUSED, round)
      }
      expect(read).toEqual([])

      first.engine.resume(group)

      expect(await recorder.received(firstHandler, MEMBER_PAUSED, 2)).toHaveLength(2)
    })

    it('gives a restarted static member its partitions back without a rebalance', async context => {
      const group = `caffeine-e2e-member-static-${RUN}`
      const joins: Array<{ generationId: number; assignments: Array<{ partitions: number[] }> }> = []
      const joined = (payload: KafkaConsumerEventPayload): void => {
        joins.push(payload.detail as (typeof joins)[number])
      }
      const first = await startDelivery(
        context,
        group,
        k => k.consumer({ groupInstanceId: 'a' }),
        'kafka-member-static',
      )
      first.engine.on('consumer:group:join', joined)
      await Promise.all([
        startDelivery(context, group, k => k.consumer({ groupInstanceId: 'b' }), 'kafka-member-static'),
        assigned(first.engine, group, 2, [0, 1], AbortSignal.timeout(60_000)),
        // The broker may report the split before the first application learned of it.
        expect.poll(() => joins.at(-1)?.assignments[0]?.partitions.length, { timeout: 60_000 }).toBe(1),
      ])
      const before = joins.at(-1)!
      await first.app.close()

      const restarted = createApplication({ profiles: ['kafka-member-static'] }).install(
        Kafka(k => k.brokers(KAFKA_BROKER).clientID('caffeine-e2e').groupID(group).consumer({ groupInstanceId: 'a' })),
      )
      context.onTestFinished(() => restarted.close())
      await restarted.bootstrap()
      restarted.container.get(KafkaListenerContainer).on('consumer:group:join', joined)
      await restarted.run()

      const after = joins.at(-1)!
      expect(after).not.toBe(before)
      expect(after.generationId).toBe(before.generationId)
      expect(after.assignments).toEqual(before.assignments)
      const described = await app.container.get(KafkaAdmin).describeGroups({ groups: [group] })
      const instanceIDs = [...described.get(group)!.members.values()].map(member => member.groupInstanceId)
      expect(new Set(instanceIDs)).toEqual(new Set(['a', 'b']))

      const partition = after.assignments[0]!.partitions[0]!
      await sendMessages([{ topic: MEMBER_STATIC, value: 'back', partition }])
      expect(await recorder.received(restarted.container.get(MemberStaticConsumer), MEMBER_STATIC, 1)).toEqual(['back'])
    })

    it('handles what it reads from a partition gained in the first round of a cooperative rebalance', async context => {
      const group = `caffeine-e2e-member-round-${RUN}`
      const values = ['r1', 'r2']
      const read: string[] = []
      const bothRead = Promise.withResolvers<void>()
      context.onTestFinished(() => bothRead.resolve())
      let swapped = false

      // A lone member owns partition 0 only. A second one makes it give 0 up and gain 1 in one round, and gets 0 in the
      // next.
      const swap: GroupPartitionsAssigner = (_current, members) => {
        const ids = [...members.keys()]
        const ownerOf = (partition: number): string | undefined =>
          ids.find(id => members.get(id)?.ownedPartitions?.some(owned => owned.partitions.includes(partition)))
        const owned = new Map<string, number>()
        const holder = ownerOf(0)
        if (ids.length === 1) {
          owned.set(ids[0]!, 0)
        } else if (holder !== undefined) {
          owned.set(holder, 1)
          swapped = true
        } else {
          const keeper = ownerOf(1)
          for (const id of ids) {
            owned.set(id, id === keeper ? 1 : 0)
          }
        }
        return ids.map(memberId => {
          const partition = owned.get(memberId)
          return {
            memberId,
            assignments: new Map(
              partition === undefined ? [] : [[MEMBER_ROUND, { topic: MEMBER_ROUND, partitions: [partition] }]],
            ),
          }
        })
      }

      // Nothing is committed on partition 1, so its position is what the first application read.
      await sendMessages(values.map(value => ({ topic: MEMBER_ROUND, value, partition: 1 })))
      const first = await startDelivery(
        context,
        group,
        k =>
          k
            .consumer({
              ...cooperative,
              partitionAssigner: swap,
              // Awaited before the second round starts: it holds it until the first one's partition was read.
              protocolsMetadata: async () => {
                if (swapped) {
                  await bothRead.promise
                }
                return Buffer.alloc(0)
              },
            })
            .deserializers(
              observing(value => {
                read.push(value)
                if (read.length === values.length) {
                  bothRead.resolve()
                }
              }),
            ),
        'kafka-member-round',
      )
      const readAtJoin = Promise.withResolvers<string[]>()
      first.engine.on('consumer:group:join', () => readAtJoin.resolve([...read]))
      await startDelivery(
        context,
        group,
        k => k.consumer({ ...cooperative, partitionAssigner: swap }),
        'kafka-member-round',
      )

      // Read after the join, they would say nothing about the first round.
      expect(await readAtJoin.promise).toEqual(values)
      expect(await recorder.received(first.app.container.get(MemberRoundConsumer), MEMBER_ROUND, 2)).toEqual(values)
    })

    it('fails start-up with what a partition assigner throws', async context => {
      const thrown = new ErrBoom('the assigner broke')

      const starting = startDelivery(
        context,
        `caffeine-e2e-member-assigner-start-${RUN}`,
        k =>
          k.consumer({
            partitionAssigner: () => {
              throw thrown
            },
          }),
        'kafka-member-assigner',
      )

      await expect(starting).rejects.toBe(thrown)
    })

    it('recovers a group whose partition assigner threw during a rebalance', async context => {
      const group = `caffeine-e2e-member-assigner-${RUN}`
      const thrown = new ErrBoom('the assigner broke')
      let broken = false
      const assigning = (k: KafkaBuilder): KafkaBuilder =>
        k.consumer({
          partitionAssigner: (...args) => {
            if (broken) {
              broken = false
              throw thrown
            }
            return roundRobinAssigner(...args)
          },
        })
      const first = await startDelivery(context, group, assigning, 'kafka-member-assigner')
      const failed = Promise.withResolvers<unknown>()
      first.engine.on('error', payload => failed.resolve(payload.error))

      broken = true
      const [second] = await Promise.all([
        startDelivery(context, group, assigning, 'kafka-member-assigner'),
        assigned(first.engine, group, 2, [0, 1], AbortSignal.timeout(60_000)),
      ])
      expect(await failed.promise).toBe(thrown)

      await sendMessages([0, 1].map(partition => ({ topic: MEMBER_ASSIGNER, value: `a${partition}`, partition })))
      const handlers = [first, second].map(({ app: delivery }) => delivery.container.get(MemberAssignerConsumer))
      expect(await recorder.receivedDistinct(handlers, MEMBER_ASSIGNER, 2)).toEqual(new Set(['a0', 'a1']))
    })
  })

  describe('consumer group protocol', { timeout: 90_000 }, () => {
    const brokerAssigned = { groupProtocol: 'consumer' } as const

    // Resolves once `engine` gave partitions up and holds its new assignment. Called before the member that causes it
    // starts.
    const rebalanced = async (engine: KafkaListenerContainer): Promise<void> => {
      const started = Promise.withResolvers<void>()
      engine.on('consumer:group:rebalance', () => started.resolve())
      await started.promise
      await expect.poll(() => engine.status(), { timeout: 60_000 }).toBe('running')
    }

    it('hands a partition over without handling what it had read from it', async context => {
      const group = `caffeine-e2e-member-broker-${RUN}`
      const holds = ['p0-1', 'p1-1'].map(value => recorder.hold(value, context))
      const read: string[] = []
      const allRead = Promise.withResolvers<void>()
      await sendMessages(
        [0, 1].flatMap(partition =>
          [1, 2].map(n => ({ topic: MEMBER_BROKER, value: `p${partition}-${n}`, partition })),
        ),
      )
      const first = await startDelivery(
        context,
        group,
        k =>
          k.consumer(brokerAssigned).deserializers(
            observing(value => {
              read.push(value)
              if (read.length === 4) {
                allRead.resolve()
              }
            }),
          ),
        'kafka-member-broker',
      )
      const firstHandler = first.app.container.get(MemberBrokerConsumer)
      await Promise.all([allRead.promise, ...holds.map(hold => hold.started)])

      const [second] = await Promise.all([
        startDelivery(context, group, k => k.consumer(brokerAssigned), 'kafka-member-broker'),
        rebalanced(first.engine),
      ])
      const secondHandler = second.app.container.get(MemberBrokerConsumer)
      // Never committed, so the new owner starts at the record the first application still handles.
      const [handedOver] = await recorder.received(secondHandler, MEMBER_BROKER, 1)
      const [moved, kept] = handedOver === 'p0-1' ? ['p0', 'p1'] : ['p1', 'p0']
      for (const hold of holds) {
        hold.release()
      }
      await recorder.received(secondHandler, MEMBER_BROKER, 2)
      await recorder.received(firstHandler, MEMBER_BROKER, 3)
      await sendMessages([0, 1].map(partition => ({ topic: MEMBER_BROKER, value: `p${partition}-3`, partition })))

      expect(await recorder.received(secondHandler, MEMBER_BROKER, 3)).toEqual([1, 2, 3].map(n => `${moved}-${n}`))
      const handled = await recorder.received(firstHandler, MEMBER_BROKER, 4)
      expect(new Set(handled)).toEqual(new Set([`${moved}-1`, ...[1, 2, 3].map(n => `${kept}-${n}`)]))
    })

    it('handles nothing again that it had read of a partition before it left and came back', async context => {
      const group = `caffeine-e2e-member-broker-back-${RUN}`
      // The assignor has the first member keep partition 0.
      const settings = { ...brokerAssigned, groupRemoteAssignor: 'uniform' }
      const hold = recorder.hold('p0-1', context)
      let reads = 0
      const allRead = Promise.withResolvers<void>()
      const readBack = Promise.withResolvers<void>()
      await sendMessages(
        [0, 1].flatMap(partition =>
          [1, 2, 3].map(n => ({ topic: MEMBER_BROKER_BACK, value: `p${partition}-${n}`, partition })),
        ),
      )
      const first = await startDelivery(
        context,
        group,
        k =>
          k.consumer(settings).deserializers(
            observing(value => {
              reads++
              if (reads === 6) {
                allRead.resolve()
              }
              if (value === 'p1-4') {
                readBack.resolve()
              }
            }),
          ),
        'kafka-member-broker-back',
      )
      const firstHandler = first.app.container.get(MemberBrokerBackConsumer)
      // With its buffer full of partition 0, the records of partition 1 wait in the stream.
      await Promise.all([allRead.promise, hold.started])

      const [second] = await Promise.all([
        startDelivery(context, group, k => k.consumer(settings), 'kafka-member-broker-back'),
        rebalanced(first.engine),
      ])
      const secondHandler = second.app.container.get(MemberBrokerBackConsumer)
      expect(await recorder.received(secondHandler, MEMBER_BROKER_BACK, 3)).toEqual(['p1-1', 'p1-2', 'p1-3'])
      await second.app.close()
      await sendMessages([{ topic: MEMBER_BROKER_BACK, value: 'p1-4', partition: 1 }])
      await readBack.promise
      hold.release()

      await recorder.includes(firstHandler, MEMBER_BROKER_BACK, 'p1-4')
      await recorder.includes(firstHandler, MEMBER_BROKER_BACK, 'p0-3')
      expect(new Set(recorder.values(firstHandler, MEMBER_BROKER_BACK))).toEqual(
        new Set(['p0-1', 'p0-2', 'p0-3', 'p1-4']),
      )
    })

    it('keeps a paused group paused through a rebalance', async context => {
      const group = `caffeine-e2e-member-broker-paused-${RUN}`
      const round = (name: string): Promise<void> =>
        sendMessages(
          [0, 1].map(partition => ({ topic: MEMBER_BROKER_PAUSED, value: `p${partition}-${name}`, partition })),
        )
      const read: string[] = []
      await round('0')
      const first = await startDelivery(
        context,
        group,
        k => k.consumer(brokerAssigned).deserializers(observing(value => read.push(value))),
        'kafka-member-broker-paused',
      )
      const firstHandler = first.app.container.get(MemberBrokerPausedConsumer)
      await recorder.received(firstHandler, MEMBER_BROKER_PAUSED, 2)
      await expect
        .poll(() => committedOffset(group, MEMBER_BROKER_PAUSED, [0, 1]), { timeout: 10_000, interval: 100 })
        .toBe(2n)
      first.engine.pause(group)

      const [second] = await Promise.all([
        startDelivery(context, group, k => k.consumer(brokerAssigned), 'kafka-member-broker-paused'),
        rebalanced(first.engine),
      ])
      const secondHandler = second.app.container.get(MemberBrokerPausedConsumer)
      // Catches a resumed stream that reads before the second application handled two rounds. That the stream is paused
      // again at the assignment itself is pinned in pause_resume.test.ts.
      for (const n of [1, 2]) {
        await round(String(n))
        await recorder.received(secondHandler, MEMBER_BROKER_PAUSED, n)
      }
      expect(read).toHaveLength(2)

      first.engine.resume(group)

      expect(await recorder.received(firstHandler, MEMBER_BROKER_PAUSED, 4)).toHaveLength(4)
    })

    it('fails start-up when the broker does not have the assignor', async context => {
      const starting = startDelivery(
        context,
        `caffeine-e2e-member-broker-assignor-${RUN}`,
        k => k.consumer({ ...brokerAssigned, groupRemoteAssignor: 'nope' }),
        'kafka-member-broker',
      )

      const error: unknown = await starting.then(
        () => undefined,
        (reason: unknown) => reason,
      )
      expect(findErrorBy(error as Error, 'apiId', 'UNSUPPORTED_ASSIGNOR')).not.toBe(null)
    })

    it('joins its group again after the broker removed it', async context => {
      const group = `caffeine-e2e-member-broker-removed-${RUN}`
      const members: string[] = []
      const delivery = createApplication({ profiles: ['kafka-member-broker-removed'] }).install(
        Kafka(k => k.brokers(KAFKA_BROKER).clientID('caffeine-e2e').groupID(group).consumer(brokerAssigned)),
      )
      context.onTestFinished(() => delivery.close())
      await delivery.bootstrap()
      const engine = delivery.container.get(KafkaListenerContainer)
      const failed = Promise.withResolvers<unknown>()
      engine.on('consumer:group:join', payload => members.push((payload.detail as { memberId: string }).memberId))
      engine.on('error', payload => failed.resolve(payload.error))
      await delivery.run()

      await app.container
        .get(KafkaAdmin)
        .removeMembersFromConsumerGroup({ groupId: group, members: [{ memberId: members[0]! }] })

      expect(findErrorBy((await failed.promise) as Error, 'apiId', 'UNKNOWN_MEMBER_ID')).not.toBe(null)
      await expect.poll(() => engine.status(), { timeout: 60_000 }).toBe('running')
      expect(members).toHaveLength(2)
      expect(members[1]).not.toBe(members[0])
      await sendMessages(
        [0, 1].map(partition => ({ topic: MEMBER_BROKER_REMOVED, value: `back-${partition}`, partition })),
      )
      const handler = delivery.container.get(MemberBrokerRemovedConsumer)
      expect(new Set(await recorder.received(handler, MEMBER_BROKER_REMOVED, 2))).toEqual(new Set(['back-0', 'back-1']))
    })
  })

  describe('listeners of one group', () => {
    it(
      'hands each listener of a group every record of its own topic, whatever its deserializers',
      { timeout: 60_000 },
      async context => {
        const group = `caffeine-e2e-pair-topics-${RUN}`
        const { app: pair, engine } = await startDelivery(context, group, k => k, 'kafka-pair-topics')
        const a = pair.container.get(PairTopicA)
        const b = pair.container.get(PairTopicB)
        await assigned(engine, group, 2, [0, 0, 1, 1], AbortSignal.timeout(30_000))

        const values = (prefix: string): string[] => Array.from({ length: 10 }, (_, index) => `${prefix}${index}`)
        await sendMessages([
          ...values('a').map((value, index) => ({ topic: PAIR_A, value, partition: index % 2 })),
          ...values('b').map((value, index) => ({ topic: PAIR_B, value, partition: index % 2 })),
        ])

        expect((await recorder.received(a, PAIR_A, 10)).sort()).toEqual(values('a').sort())
        // B reads the JSON text of each value, quotes included.
        expect((await recorder.received(b, PAIR_B, 10)).sort()).toEqual(
          values('b')
            .map(value => `"${value}"`)
            .sort(),
        )
      },
    )

    it(
      'splits a topic between two listeners of one group, so each record reaches one of them',
      { timeout: 60_000 },
      async context => {
        const group = `caffeine-e2e-pair-shared-${RUN}`
        const { app: pair, engine } = await startDelivery(context, group, k => k, 'kafka-pair-shared')
        const a = pair.container.get(PairSharedA)
        const b = pair.container.get(PairSharedB)
        await assigned(engine, group, 2, [0, 1], AbortSignal.timeout(30_000))

        const values = Array.from({ length: 10 }, (_, index) => `s${index}`)
        await sendMessages(values.map((value, index) => ({ topic: PAIR_SHARED, value, partition: index % 2 })))
        await recorder.receivedDistinct([a, b], PAIR_SHARED, 10)

        expect([...recorder.values(a, PAIR_SHARED), ...recorder.values(b, PAIR_SHARED)].sort()).toEqual(
          [...values].sort(),
        )
        const byA = recorder.partitions(a, PAIR_SHARED, values)
        const byB = recorder.partitions(b, PAIR_SHARED, values)
        expect(byA).toHaveLength(1)
        expect(byB).toHaveLength(1)
        expect(byA).not.toEqual(byB)
      },
    )
  })

  describe('pause and resume', () => {
    it('takes nothing while paused, stays in the group and loses nothing', async context => {
      const group = `caffeine-e2e-pause-${RUN}`
      const { handler, engine } = await startDelivery(context, group)
      const hold = recorder.hold('p1', context)

      await send(PAUSE, 'p1', 'p2')
      await hold.started
      const owned = await groupAssignment(group)
      expect(owned.size).toBe(1)

      engine.pause(group)
      hold.release()
      await expect.poll(() => committedOffset(group, PAUSE), { timeout: 10_000, interval: 100 }).toBe(1n)
      await send(PAUSE, 'p3', 'p4')

      expect(await groupAssignment(group)).toEqual(owned)
      expect(recorder.values(handler!, PAUSE)).toEqual(['p1'])

      engine.resume(group)

      expect(await recorder.received(handler!, PAUSE, 4)).toEqual(['p1', 'p2', 'p3', 'p4'])
      expect(await groupAssignment(group)).toEqual(owned)
      await engine.stop()
      expect(await committedOffset(group, PAUSE)).toBe(4n)
    })
  })

  describe('batch listeners', () => {
    it('hands over at most the batch size, in order, and commits to the end', async context => {
      const group = `caffeine-e2e-batch-size-${RUN}`
      const values = Array.from({ length: 25 }, (_, i) => `n${i}`)
      await send(BATCH_SIZE, ...values)

      const { app: batching, engine } = await startDelivery(context, group, k => k, 'kafka-batch-size')
      const handler = batching.container.get(BatchSizeConsumer)

      expect(await recorder.received(handler, BATCH_SIZE, 25)).toEqual(values)
      await engine.stop()
      expect(handler.sizes.filter(size => size < 1 || size > 10)).toEqual([])
      expect(await committedOffset(group, BATCH_SIZE)).toBe(25n)
    })

    it('commits only what succeeded when part of a batch fails', async context => {
      const group = `caffeine-e2e-batch-partial-${RUN}`
      await send(BATCH_PARTIAL, 'q0', 'q1', 'q2', 'q3', 'q4', 'q5')

      const retried = Promise.withResolvers<void>()
      const first = await startDelivery(
        context,
        group,
        k => k.onFailure(() => retried.resolve()),
        'kafka-batch-failing',
      )
      await retried.promise
      await first.engine.stop()

      expect(recorder.values(first.app.container.get(BatchFailingConsumer), BATCH_PARTIAL)).toEqual(['q0', 'q1', 'q2'])
      expect(await committedOffset(group, BATCH_PARTIAL)).toBe(2n)

      const second = await startDelivery(context, group, k => k, 'kafka-batch-replay')
      const replay = second.app.container.get(BatchReplayConsumer)
      expect(await recorder.received(replay, BATCH_PARTIAL, 4)).toEqual(['q2', 'q3', 'q4', 'q5'])
    })
  })

  describe('retry', () => {
    it('retries in place and commits only after the last attempt', async context => {
      const group = `caffeine-e2e-inplace-${RUN}`
      const { app: retrying } = await startDelivery(context, group, k => k, 'kafka-inplace')
      const handler = retrying.container.get(InPlaceConsumer)
      const last = recorder.hold('x#3', context)

      await send(INPLACE, 'x')
      await last.started
      // The last attempt is held after two failed ones: nothing may be committed before it succeeds.
      expect(await committedOffset(group, INPLACE)).toBe(-1n)
      last.release()
      expect(await recorder.received(handler, INPLACE, 3)).toEqual(['x#1', 'x#2', 'x#3'])
      await retrying.close()

      expect(recorder.values(handler, INPLACE)).toEqual(['x#1', 'x#2', 'x#3'])
      expect(await committedOffset(group, INPLACE)).toBe(1n)

      const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })
      try {
        expect((await admin.listTopics()).filter(topic => topic.includes(`-${group}-retry-`))).toEqual([])
      } finally {
        await admin.close()
      }
    })

    it('does not hold a short retry tier behind a long one', async context => {
      const group = `caffeine-e2e-tiers-${RUN}`
      const { app: tiered } = await startDelivery(
        context,
        group,
        k => k.retryTopics({ attempts: 3, backoff: { type: 'exponential', delay: 100, multiplier: 36000 } }),
        'kafka-tiers',
      )
      const handler = tiered.container.get(TiersConsumer)

      await send(TIERS, 'slow')
      // Its second attempt failed, so `slow` waits in the one-hour tier.
      await readRecords(`${TIERS}-${group}-retry-1`, 1, context)
      await send(TIERS, 'fast')

      expect(await recorder.received(handler, TIERS, 4)).toEqual(['slow#1', 'slow#2', 'fast#1', 'fast#2'])
    })

    it('dead-letters the original bytes with the source coordinates', async context => {
      const group = `caffeine-e2e-bytes-${RUN}`
      const bytes = Buffer.from('{ "v" :  "bad" }')
      await startDelivery(
        context,
        group,
        k => k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 } }).deadLetter(),
        'kafka-bytes',
      )

      await send(BYTES, 'ok', 'ok', 'ok')
      await produceRaw(BYTES, [bytes], { tenant: 't1' })
      const [record] = await readRecords(`${BYTES}-${group}.DLT`, 1, context)

      expect(Buffer.compare(record!.value, bytes)).toBe(0)
      expect(Object.fromEntries(record!.headers)).toMatchObject({
        tenant: 't1',
        'x-exception-class': 'ErrBoom',
        'x-original-topic': BYTES,
        'x-original-partition': '0',
        'x-original-offset': '3',
        'x-attempts': '2',
      })
    })

    it('sends a not-retryable error straight to the dead-letter topic', async context => {
      const group = `caffeine-e2e-fatal-${RUN}`
      await startDelivery(
        context,
        group,
        k =>
          k
            .retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 } })
            .deadLetter()
            .notRetryable(ErrFatal),
        'kafka-fatal',
      )

      await send(FATAL, 'fatal')
      const [record] = await readRecords(`${FATAL}-${group}.DLT`, 1, context)

      expect(record!.headers.get('x-attempts')).toBe('1')

      const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })
      try {
        const [listed] = await admin.listOffsets({
          topics: [
            {
              name: `${FATAL}-${group}-retry-0`,
              partitions: [{ partitionIndex: 0, timestamp: ListOffsetTimestamps.LATEST }],
            },
          ],
        })
        expect(listed?.partitions[0]?.offset).toBe(0n)
      } finally {
        await admin.close()
      }
    })
  })

  describe('deserialization', () => {
    it('recovers a bad payload with its bytes', async context => {
      const group = `caffeine-e2e-deser-${RUN}`
      const bytes = Buffer.from('{not json')
      const failed = Promise.withResolvers<{ error: unknown; record: KafkaMessage }>()
      const { app: delivery } = await startDelivery(
        context,
        group,
        k => k.recoverer((record, error) => failed.resolve({ error, record })),
        'kafka-deser',
      )

      await produceRaw(DESER, [bytes])
      const { error, record } = await failed.promise
      await delivery.close()

      expect(error).toBeInstanceOf(ErrKafkaDeserialization)
      expect((error as ErrKafkaDeserialization).part).toBe('value')
      expect(Buffer.compare(record.value as Buffer, bytes)).toBe(0)
      expect(deserListenerRuns).toBe(0)
      expect(await committedOffset(group, DESER)).toBe(1n)
    })
  })

  describe('records without a value', () => {
    it('writes null and undefined as no value, whichever method sends them', async context => {
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-no-value-${RUN}`, k =>
        k.brokers(KAFKA_BROKER),
      )
      await producing.run()
      const kafkaProducer = producing.container.get<KafkaProducer>(KafkaProducer)
      const record = (value: unknown): KafkaOutboundMessage => ({ topic: NO_VALUE, key: 'k', value })

      await kafkaProducer.send(NO_VALUE, null, { key: 'k' })
      await kafkaProducer.send(NO_VALUE, undefined, { key: 'k' })
      await kafkaProducer.sendMessage(record(null))
      await kafkaProducer.sendBatch([record(0), record(null), record(''), record(undefined), record(false)])
      const stream = kafkaProducer.asStream()
      stream.write(record(null))
      stream.write(record('last'))
      await stream.close()

      const records = await readRecords(NO_VALUE, 10, context)
      expect(records.map(({ value }) => value?.toString())).toEqual([
        undefined,
        undefined,
        undefined,
        '0',
        undefined,
        '""',
        undefined,
        'false',
        undefined,
        '"last"',
      ])
    })

    it('gives a listener undefined for a null, which a schema refuses without tombstones', async context => {
      const refused = Promise.withResolvers<{ error: unknown; record: KafkaMessage }>()
      const reading = secureApp(context, 'kafka-no-value', `caffeine-e2e-no-value-read-${RUN}`, k =>
        k.brokers(KAFKA_BROKER).recoverer((record, error) => refused.resolve({ error, record })),
      )
      await reading.run()
      const kafkaProducer = reading.container.get<KafkaProducer>(KafkaProducer)

      await kafkaProducer.send(NO_VALUE_READ, null)
      await kafkaProducer.send(NO_VALUE_READ, 1)

      const handler = reading.container.get(NoValueConsumer)
      expect(await handler.unchecked.all).toEqual([undefined, 1])
      expect(await handler.accepting.all).toEqual([undefined, 1])
      expect(await handler.refusing.all).toEqual([1])
      const { error, record } = await refused.promise
      expect(error).toBeInstanceOf(ErrKafkaInvalidValue)
      expect(record.offset).toBe(0n)
    })
  })

  describe('named instances', () => {
    it('keeps two named instances isolated', async context => {
      const a = `caffeine-e2e-isolation-a-${RUN}`
      const b = `caffeine-e2e-isolation-b-${RUN}`
      // `retryTopics({ attempts: 1 })` has no retry tier and names the group's dead-letter topic, so the engine creates
      // it at start: without `producer.autocreateTopics` no send creates a topic.
      const isolated = createApplication({ profiles: ['kafka-isolation'] })
        .install(Kafka('orders', k => k.brokers(KAFKA_BROKER).clientID('caffeine-e2e').groupID(a)))
        .install(
          Kafka('audit', k =>
            k
              .brokers(KAFKA_BROKER)
              .clientID('caffeine-e2e')
              .groupID(b)
              .serializers({ key: key => (key === undefined ? undefined : Buffer.from(`audit:${key}`)) })
              .retryTopics({ attempts: 1 })
              .deadLetter(),
          ),
        )
      context.onTestFinished(() => isolated.close())
      await isolated.run()

      const orders = isolated.container.get(OrdersConsumer)
      const audit = isolated.container.get(AuditConsumer)
      const ordersProducer = isolated.container.get(IKafkaProducer('orders'))
      const auditProducer = isolated.container.get(IKafkaProducer('audit'))
      expect(ordersProducer).not.toBe(auditProducer)

      await ordersProducer.send(ISOLATION, 'ok', { key: 'k' })
      await auditProducer.send(ISOLATION, 'poison', { key: 'k' })

      expect(await recorder.received(orders, ISOLATION, 2)).toEqual(['k/ok', 'audit:k/poison'])
      expect(await recorder.received(audit, ISOLATION, 2)).toEqual(['k/ok', 'audit:k/poison'])

      const [dead] = await readRecords(`${ISOLATION}-${b}.DLT`, 1, context)
      expect(Buffer.compare(dead!.value, Buffer.from(JSON.stringify('poison')))).toBe(0)

      await isolated.close()

      expect(await committedOffset(a, ISOLATION)).toBe(2n)
      expect(await committedOffset(b, ISOLATION)).toBe(2n)

      const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })
      try {
        expect(await admin.listTopics()).not.toContain(`${ISOLATION}-${a}.DLT`)
      } finally {
        await admin.close()
      }
    })
  })

  // An application in its own group, closed when the test finishes. It sets no broker: each test names its own.
  function secureApp(
    { onTestFinished }: TestContext,
    profile: string,
    group: string,
    configure: (k: KafkaBuilder) => KafkaBuilder,
  ) {
    const secured = createApplication({ profiles: [profile] }).install(
      Kafka(k => configure(k.clientID('caffeine-e2e').groupID(group))),
    )
    onTestFinished(() => secured.close())
    return secured
  }

  describe('producer and headers', () => {
    it('writes each record once through the idempotent producer', async context => {
      const seen: ErrKafkaSend[] = []
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-idempotent-${RUN}`, k =>
        k.brokers(KAFKA_BROKER).onSendError(error => seen.push(error)),
      )
      await producing.run()
      const kafkaProducer = producing.container.get<KafkaProducer>(KafkaProducer)
      const values = Array.from({ length: 50 }, (_, i) => `v${i}`)

      await Promise.all(values.map(value => kafkaProducer.send(IDEMPOTENT, value)))

      expect(await latestOffset(IDEMPOTENT)).toBe(50n)
      const records = await readRecords(IDEMPOTENT, 50, context)
      const read = records.map(record => JSON.parse(record.value.toString()) as string)
      expect(read.sort()).toEqual([...values].sort())
      const batches = await recordBatches(IDEMPOTENT)
      expect(batches.length).toBeGreaterThan(0)
      expect(batches.reduce((sum, batch) => sum + batch.records.length, 0)).toBe(50)
      for (const batch of batches) {
        expect(batch.producerId).toBeGreaterThanOrEqual(0n)
      }
      expect(seen).toEqual([])
    })

    it.for(CODECS)('round-trips %s compression', async (compression, context) => {
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-codec-${compression}-${RUN}`, k =>
        k.brokers(KAFKA_BROKER).producer({ compression }),
      )
      await producing.run()
      const topic = codecTopic(compression)
      const values = [`${compression}-1`, `${compression}-2`, `${compression}-3`]

      await producing.container.get<KafkaProducer>(KafkaProducer).sendBatch(values.map(value => ({ topic, value })))

      const records = await readRecords(topic, 3, context)
      expect(records.map(record => JSON.parse(record.value.toString()) as string)).toEqual(values)
      const batches = await recordBatches(topic)
      expect(batches.length).toBeGreaterThan(0)
      expect(batches.reduce((sum, batch) => sum + batch.records.length, 0)).toBe(3)
      for (const batch of batches) {
        expect(batch.attributes & 0x07).toBe(CODEC_BITS[compression])
      }
    })

    it('round-trips binary headers, also through a retry topic', async context => {
      const reading = secureApp(context, 'kafka-headers', `caffeine-e2e-headers-${RUN}`, k => k.brokers(KAFKA_BROKER))
      await reading.run()
      const handler = reading.container.get(HeaderConsumer)
      const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i))

      await reading.container
        .get<KafkaProducer>(KafkaProducer)
        .send(HEADERS, 'headers', { headers: { 'x-bin': bytes, 'x-text': 'héllo' } })

      expect(await recorder.received(handler, HEADERS, 1)).toEqual([`${bytes.toString('hex')}|héllo`])
    })

    it('maps the headers another client wrote, also from a retry topic', async context => {
      const reading = secureApp(context, 'kafka-headers-mapped', `caffeine-e2e-headers-mapped-${RUN}`, k =>
        k.brokers(KAFKA_BROKER).headerMapper(typedHeaders),
      )
      await reading.run()
      const handler = reading.container.get(MappedHeaderConsumer)

      await produceRaw(HEADERS_MAPPED, [Buffer.from('"mapped"')], {
        source: 'checkout',
        tenant: '{"id":"t1"}',
        'x-bin': Buffer.from([0xff, 0x00]),
        [HEADER_TYPES]: '{"source":"java.lang.String","tenant":"java.util.LinkedHashMap"}',
      })

      expect(await recorder.received(handler, HEADERS_MAPPED, 1)).toEqual(['t1|checkout|ff00'])
    })

    it('writes the headers its mapper makes, for another client to read', async context => {
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-headers-written-${RUN}`, k =>
        k.brokers(KAFKA_BROKER).headerMapper(typedHeaders),
      )
      await producing.run()

      await producing.container
        .get(IKafkaProducer<Tenant>())
        .send(HEADERS_WRITTEN, 'written', { headers: { tenant: { id: 't1' } } })

      const [record] = await readRecords(HEADERS_WRITTEN, 1, context)
      expect(Object.fromEntries(record!.headers)).toEqual({
        tenant: '{"id":"t1"}',
        [HEADER_TYPES]: '{"tenant":"java.util.LinkedHashMap"}',
      })
    })

    it("creates and describes a topic through the instance's admin client", async context => {
      const topic = `caffeine-e2e-admin-${RUN}`
      const app = secureApp(context, 'kafka-admin', `caffeine-e2e-admin-${RUN}`, k => k.brokers(KAFKA_BROKER))
      await app.bootstrap()
      const admin = app.container.get(KafkaAdmin)

      await admin.createTopics({ topics: [topic], partitions: 2, replicas: 1 })

      expect((await admin.metadata({ topics: [topic] })).topics.get(topic)?.partitionsCount).toBe(2)
    })
  })

  // Each needs `auto.create.topics.enable`, which the compose broker sets and a custom KAFKA_BROKER may not.
  describe.skipIf(process.env.KAFKA_BROKER !== undefined)('topics the broker creates', () => {
    it('creates a topic a send names, with producer.autocreateTopics', async context => {
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-autocreate-${RUN}`, k =>
        k.brokers(KAFKA_BROKER).producer({ autocreateTopics: true }),
      )
      await producing.run()

      const result = await producing.container.get<KafkaProducer>(KafkaProducer).send(AUTOCREATE, 'first')

      expect(result).toEqual({ offsets: [{ topic: AUTOCREATE, partition: 0, offset: 0n }] })
    })

    it('creates the dead-letter topic of a blocking retry, which nothing creates at start', async context => {
      const group = `caffeine-e2e-autocreate-dlt-${RUN}`
      const value = `autocreate-${RUN}`
      const { app: delivery } = await startDelivery(
        context,
        group,
        k => k.producer({ autocreateTopics: true }).deadLetter().notRetryable(ErrFatal),
        'kafka-fatal',
      )

      await send(FATAL, value)
      await recorder.includes(delivery.container.get(FatalConsumer), FATAL, value)
      // Waits for the dead letter of the record in flight.
      await delivery.close()

      // The new group also read what an earlier test left in the topic, so only the source is known.
      const [record] = await readRecords(`${FATAL}-${group}.DLT`, 1, context)
      expect(record!.headers.get('x-original-topic')).toBe(FATAL)
    })
  })

  // Each needs the compose broker's SASL and mutual-TLS listeners, which a custom KAFKA_BROKER may not have.
  describe.skipIf(process.env.KAFKA_BROKER !== undefined)('connection', () => {
    async function roundTrip(secured: ReturnType<typeof secureApp>, value: string): Promise<void> {
      await secured.run()
      const handler = secured.container.get(SecureConsumer)
      const received = recorder.includes(handler, SECURE, value)
      await secured.container.get<KafkaProducer>(KafkaProducer).send(SECURE, value)
      await received
    }

    it("reaches the secured broker through the admin client with the instance's SASL and TLS", async context => {
      const secured = secureApp(context, 'kafka-admin', `caffeine-e2e-admin-plain-${RUN}`, k =>
        k.config({
          brokers: KAFKA_SECURE_BROKER,
          sasl: { mechanism: 'PLAIN', ...SASL_USERS.plain },
          tls: { ca: testTLSCertificate() },
        }),
      )
      await secured.bootstrap()

      const { topics } = await secured.container.get(IKafkaAdmin()).metadata({ topics: [SECURE] })

      expect(topics.get(SECURE)?.partitionsCount).toBe(1)
    })

    it('connects with SASL PLAIN over TLS from the configuration block', async context => {
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-plain-${RUN}`, k =>
        k.config({
          brokers: KAFKA_SECURE_BROKER,
          sasl: { mechanism: 'PLAIN', ...SASL_USERS.plain },
          tls: { ca: testTLSCertificate() },
        }),
      )

      await roundTrip(secured, `plain-${RUN}`)
    })

    it.for(['SCRAM-SHA-256', 'SCRAM-SHA-512'] as const)('connects with SASL %s', async (mechanism, context) => {
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-${mechanism.toLowerCase()}-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({ mechanism, ...SASL_USERS.scram })
          .tls({ ca: testTLSCertificate() }),
      )

      await roundTrip(secured, `${mechanism}-${RUN}`)
    })

    it('connects with mutual TLS', async context => {
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-mtls-${RUN}`, k =>
        k.brokers(KAFKA_MTLS_BROKER).tls({ ca: testTLSCertificate(), ...testTLS() }),
      )

      await roundTrip(secured, `mtls-${RUN}`)
    })

    // The library retries the refused connection before it gives up, so this takes a while: a send, the shortest path
    // to the broker, keeps it inside the budget.
    it('refuses a mutual-TLS connection without a client certificate', { timeout: 60_000 }, async context => {
      const seen: ErrKafkaSend[] = []
      const anonymous = secureApp(context, 'kafka-producer', `caffeine-e2e-mtls-anon-${RUN}`, k =>
        k
          .brokers(KAFKA_MTLS_BROKER)
          .tls({ ca: testTLSCertificate() })
          .onSendError(error => seen.push(error)),
      )
      await anonymous.run()

      const error = await anonymous.container
        .get<KafkaProducer>(KafkaProducer)
        .send(SECURE, `mtls-anon-${RUN}`)
        .catch((reason: unknown) => reason)

      if (!(error instanceof ErrKafkaSend)) {
        throw new Error(`expected ErrKafkaSend, got ${String(error)}`)
      }
      if (!(error.cause instanceof Error)) {
        throw new Error('expected an Error cause')
      }
      expect(findErrorBy(error.cause, 'code', 'PLT_KFK_NETWORK')).not.toBeNull()
      expect(error.cause).not.toBeInstanceOf(ErrKafkaAuthentication)
      expect(error.records).toEqual([
        { topic: SECURE, value: `mtls-anon-${RUN}`, key: undefined, headers: undefined, partition: undefined },
      ])
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(error)
    })

    it('fails start-up with ErrKafkaAuthentication on a wrong password', async context => {
      const password = `wrong-${RUN}`
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-wrong-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({ mechanism: 'SCRAM-SHA-256', username: SASL_USERS.scram.username, password })
          .tls({ ca: testTLSCertificate() }),
      )

      const error = await secured.run().catch((reason: unknown) => reason)

      expect(error).toBeInstanceOf(ErrKafkaAuthentication)
      expect(error).toMatchObject({ code: 'ERR_KAFKA_AUTHENTICATION' })
      expect((error as Error).message).not.toContain(password)
    })

    it('connects with SASL OAUTHBEARER', async context => {
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-oauth-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({ mechanism: 'OAUTHBEARER', token: () => oauthToken(1 * Hour) })
          .tls({ ca: testTLSCertificate() }),
      )

      await roundTrip(secured, `oauth-${RUN}`)
    })

    it('fails start-up with ErrKafkaAuthentication on an expired token', async context => {
      const token = oauthToken(-30 * Second)
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-oauth-expired-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({ mechanism: 'OAUTHBEARER', token: () => token })
          .tls({ ca: testTLSCertificate() }),
      )

      const error = await secured.run().catch((reason: unknown) => reason)

      expect(error).toBeInstanceOf(ErrKafkaAuthentication)
      expect(error).toMatchObject({ code: 'ERR_KAFKA_AUTHENTICATION' })
      expect((error as Error).message).not.toContain(token)
    })

    it('re-authenticates an idle connection with a token read again', async context => {
      let reads = 0
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-oauth-reauth-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({
            mechanism: 'OAUTHBEARER',
            token: () => {
              reads++
              return oauthToken(1 * Hour)
            },
            // Half of the 5 s session the broker announces.
            reauthFraction: 0.5,
          })
          .tls({ ca: testTLSCertificate() }),
      )
      await producing.run()
      const kafkaProducer = producing.container.get<KafkaProducer>(KafkaProducer)
      await kafkaProducer.send(SECURE, `oauth-reauth-first-${RUN}`)
      const readsBefore = reads

      // Only a connection already authenticated emits it.
      const extended = Promise.withResolvers<void>()
      kafkaProducer.producer().once('client:broker:sasl:authentication:extended', () => extended.resolve())
      await extended.promise

      expect(reads).toBeGreaterThan(readsBefore)
      await expect(kafkaProducer.send(SECURE, `oauth-reauth-next-${RUN}`)).resolves.toMatchObject({
        offsets: [{ topic: SECURE, partition: 0 }],
      })
    })

    it("connects through an authenticate of the application's own", async context => {
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-authenticate-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({
            mechanism: 'PLAIN',
            // The only place with credentials: the library's own exchange would have none.
            authenticate: (_mechanism, connection, api, _username, _password, _token, callback) =>
              saslPlain.authenticate(api, connection, SASL_USERS.plain.username, SASL_USERS.plain.password, callback),
          })
          .tls({ ca: testTLSCertificate() }),
      )

      await roundTrip(secured, `authenticate-${RUN}`)
    })

    it('fails start-up with ErrKafkaAuthentication when an async authenticate rejects', async context => {
      const refused = Object.assign(new Error('no ticket'), { code: 'E2E_NO_TICKET' })
      const secured = secureApp(context, 'kafka-secure', `caffeine-e2e-authenticate-rejects-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({
            mechanism: 'PLAIN',
            ...SASL_USERS.plain,
            authenticate: async () => {
              throw refused
            },
          })
          .tls({ ca: testTLSCertificate() }),
      )

      const error = await secured.run().catch((reason: unknown) => reason)

      expect(error).toBeInstanceOf(ErrKafkaAuthentication)
      expect(findErrorBy((error as Error).cause as Error, 'code', refused.code)).toBe(refused)
    })

    // A frame no Kafka request fits is a broken stream: the proxy cuts its connection and serves the next one.
    it('cuts a connection whose frame size no Kafka request fits, and keeps accepting others', async context => {
      await startLossyProxy(context)
      const sizeOf = (size: number): Buffer => {
        const prefix = Buffer.alloc(4)
        prefix.writeInt32BE(size)
        return prefix
      }
      const cutAfter = (frame: Buffer): Promise<void> =>
        new Promise((resolve, reject) => {
          const socket = connect({ host: '127.0.0.1', port: PORTS.kafkaProxy })
          // A connection that never opens is no cut. Once it has, the cut may reset it.
          socket.once('error', reject)
          socket.once('connect', () => {
            socket.off('error', reject).on('error', () => undefined)
            socket.write(frame)
          })
          socket.once('close', () => resolve())
        })

      // Shorter than a request header, then larger than any frame the specs send.
      await cutAfter(Buffer.concat([sizeOf(2), Buffer.alloc(2)]))
      await cutAfter(sizeOf(32 * 1024 * 1024))

      expect(await reachable(KAFKA_PROXIED_BROKER)).toBe(true)
    })

    // The proxy loses the broker's answer to the first send, after the broker wrote it: the producer retries it.
    it('writes a record once when the acknowledgement of its send is lost', async context => {
      const proxy = await startLossyProxy(context)
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-lost-ack-${RUN}`, k =>
        k.brokers(KAFKA_PROXIED_BROKER),
      )
      await producing.run()

      await producing.container.get<KafkaProducer>(KafkaProducer).send(LOST_ACK, `once-${RUN}`)
      await proxy.dropped

      // The send resolved after a second Produce request reached the broker: the retry, which wrote nothing new.
      expect(proxy.produces()).toBe(2)
      expect(await latestOffset(LOST_ACK)).toBe(1n)
      const [record] = await readRecords(LOST_ACK, 1, context)
      expect(JSON.parse(record!.value.toString())).toBe(`once-${RUN}`)
    })

    it('writes a record twice without idempotence when its acknowledgement is lost', async context => {
      const proxy = await startLossyProxy(context)
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-lost-ack-control-${RUN}`, k =>
        k.brokers(KAFKA_PROXIED_BROKER).producer({ idempotent: false }),
      )
      await producing.run()

      await producing.container.get<KafkaProducer>(KafkaProducer).send(LOST_ACK_CONTROL, `twice-${RUN}`)
      await proxy.dropped

      expect(proxy.produces()).toBe(2)
      expect(await latestOffset(LOST_ACK_CONTROL)).toBe(2n)
    })

    it('writes a record once when a send asks for idempotence on a non-idempotent instance and its acknowledgement is lost', async context => {
      const proxy = await startLossyProxy(context)
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-lost-ack-per-send-${RUN}`, k =>
        k.brokers(KAFKA_PROXIED_BROKER).producer({ idempotent: false }),
      )
      await producing.run()

      await producing.container
        .get<KafkaProducer>(KafkaProducer)
        .send(LOST_ACK_PER_SEND, `once-${RUN}`, { idempotent: true })
      await proxy.dropped

      // The retry reached the broker, which knew the send's producer id and sequence and wrote nothing new.
      expect(proxy.produces()).toBe(2)
      expect(await latestOffset(LOST_ACK_PER_SEND)).toBe(1n)
    })

    it('writes a record twice when a send turns idempotence off on the idempotent instance and its acknowledgement is lost', async context => {
      const proxy = await startLossyProxy(context)
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-lost-ack-per-send-off-${RUN}`, k =>
        k.brokers(KAFKA_PROXIED_BROKER),
      )
      await producing.run()

      await producing.container
        .get<KafkaProducer>(KafkaProducer)
        .send(LOST_ACK_PER_SEND_OFF, `twice-${RUN}`, { idempotent: false })
      await proxy.dropped

      expect(proxy.produces()).toBe(2)
      expect(await latestOffset(LOST_ACK_PER_SEND_OFF)).toBe(2n)
    })

    it('asStream writes every record once, in order', async context => {
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-streamed-${RUN}`, k =>
        k.brokers(KAFKA_BROKER),
      )
      await producing.run()
      const values = Array.from({ length: 7 }, (_, index) => `streamed-${index}-${RUN}`)

      const stream = producing.container.get<KafkaProducer>(KafkaProducer).asStream({ batchSize: 3 })
      for (const value of values) {
        stream.write({ topic: STREAMED, value })
      }
      await stream.close()

      expect(await latestOffset(STREAMED)).toBe(7n)
      const records = await readRecords(STREAMED, 7, context)
      expect(records.map(record => JSON.parse(record.value.toString()) as string)).toEqual(values)
    })

    it('acks none resolves unwritableNodes and no offsets', async context => {
      const producing = secureApp(context, 'kafka-producer', `caffeine-e2e-no-acks-${RUN}`, k =>
        k.brokers(KAFKA_BROKER),
      )
      await producing.run()

      const result = await producing.container
        .get<KafkaProducer>(KafkaProducer)
        .send(NO_ACKS, `unacknowledged-${RUN}`, { acks: 'none', idempotent: false })

      expect(result).toEqual({ unwritableNodes: [] })
      // The send resolved once the request was written; the record is read before the offset is checked.
      const [record] = await readRecords(NO_ACKS, 1, context)
      expect(JSON.parse(record!.value.toString())).toBe(`unacknowledged-${RUN}`)
      expect(await latestOffset(NO_ACKS)).toBe(1n)
    })

    it('reports a topic-creation authorisation error at start-up', async context => {
      const restricted = secureApp(context, 'kafka-restricted', `caffeine-e2e-restricted-${RUN}`, k =>
        k
          .brokers(KAFKA_SECURE_BROKER)
          .sasl({ mechanism: 'PLAIN', ...SASL_USERS.restricted })
          .tls({ ca: testTLSCertificate() })
          // No partition count is read, so the failure is the create.
          .topicProvisioning({ partitions: 1 }),
      )

      const error = await restricted.run().catch((reason: unknown) => reason)

      expect(error).toBeInstanceOf(ErrKafkaTopicProvisioning)
      expect(findErrorBy((error as Error).cause as Error, 'apiId', 'TOPIC_AUTHORIZATION_FAILED')).not.toBeNull()
      const admin = new Admin({ clientId: 'caffeine-e2e-meta', bootstrapBrokers: [KAFKA_BROKER] })
      try {
        expect((await admin.listTopics()).filter(topic => topic.startsWith(`${RESTRICTED}-`))).toEqual([])
      } finally {
        await admin.close()
      }
    })
  })

  describe('observability', () => {
    it('carries trace context from produce to consume', async context => {
      const processed = Promise.withResolvers<void>()
      const ended: ReadableSpan[] = []
      const tracerProvider = new TracerProvider({
        spanProcessors: [
          {
            onStart: () => undefined,
            onEnd: span => {
              ended.push(span)
              if (span.name === `process message from ${TRACE}`) {
                processed.resolve()
              }
            },
            forceFlush: async () => undefined,
            shutdown: async () => undefined,
          },
        ],
      })
      propagation.setGlobalPropagator(new W3CTraceContextPropagator())
      otelContext.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
      const instrumentation = new KafkaInstrumentation()
      instrumentation.setTracerProvider(tracerProvider)
      context.onTestFinished(() => {
        instrumentation.disable()
        propagation.disable()
        otelContext.disable()
      })
      const group = `caffeine-e2e-trace-${RUN}`
      await startDelivery(context, group, k => k.wrap(traceDelivery), 'kafka-trace')

      await send(TRACE, 't1')
      await processed.promise

      const sent = ended.filter(span => span.name === `send to ${TRACE}`)
      const process = ended.filter(span => span.name === `process message from ${TRACE}`)
      expect(sent).toHaveLength(1)
      expect(process).toHaveLength(1)
      expect(process[0]!.parentSpanContext?.spanId).toBe(sent[0]!.spanContext().spanId)
      expect(process[0]!.spanContext().traceId).toBe(sent[0]!.spanContext().traceId)
      expect(process[0]!.attributes['messaging.consumer.group.name']).toBe(group)
    })

    it('reports lag', async context => {
      const group = `caffeine-e2e-lag-${RUN}`
      const reader = new PeriodicExportingMetricReader({
        exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
        exportIntervalMillis: 3_600_000,
      })
      const meterProvider = new MeterProvider({ readers: [reader] })
      const stop = observeLag(meterProvider)
      context.onTestFinished(async () => {
        stop()
        await meterProvider.shutdown()
      })
      const lag = async (): Promise<unknown> =>
        (await reader.collect()).resourceMetrics.scopeMetrics
          .flatMap(scope => scope.metrics)
          .filter(metric => metric.descriptor.name === 'kafka.consumer.lag')
          .flatMap(metric => metric.dataPoints as Array<{ attributes: Attributes; value: unknown }>)
          .find(point => point.attributes['messaging.consumer.group.name'] === group)?.value
      await startDelivery(context, group, k => k.lagInterval(200 * Millisecond), 'kafka-lag')
      const hold = recorder.hold('l3', context)

      await send(LAG, 'l1', 'l2', 'l3', 'l4', 'l5')
      await hold.started

      // l3, l4 and l5 stay uncommitted while l3 is held, once the commits of l1 and l2 have landed.
      await expect.poll(lag, { timeout: 20_000, interval: 100 }).toBe(3)
    })
  })

  describe('resilience', { timeout: 120_000 }, () => {
    // It restarts the compose broker, which a custom KAFKA_BROKER may not be.
    it.skipIf(process.env.KAFKA_BROKER !== undefined)(
      'recovers after a broker restart and loses nothing',
      async context => {
        const group = `caffeine-e2e-recover-${RUN}`
        const { app: recovering } = await startDelivery(context, group, k => k, 'kafka-recover')
        const handler = recovering.container.get(RecoverConsumer)
        // Registered after the application's close, so it runs before it: the close needs the broker. The teardown
        // outlives the test's signal, so it has its own deadline.
        context.onTestFinished(() => upBroker(AbortSignal.timeout(60_000)))

        // The handler holds r3, so r4 and r5 are still pending behind it when the broker restarts.
        const hold = recorder.hold('r3', context)
        await send(RECOVER, 'r1', 'r2', 'r3', 'r4', 'r5')
        await hold.started
        await restartBroker(context.signal)
        hold.release()
        await send(RECOVER, 'r6', 'r7', 'r8', 'r9', 'r10')

        const handled = await recorder.receivedDistinct([handler], RECOVER, 10)
        await recovering.close()

        expect([...handled].sort()).toEqual(['r1', 'r10', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'])
        expect(await committedOffset(group, RECOVER)).toBe(10n)
      },
    )

    // It stops the compose broker, which a custom KAFKA_BROKER may not be.
    it.skipIf(process.env.KAFKA_BROKER !== undefined)(
      'takes readiness down while the broker is stopped and up once it is back',
      async context => {
        const { app: ready } = await startDelivery(
          context,
          `caffeine-e2e-ready-${RUN}`,
          k => k.health({ disconnectGrace: 1 * Second }),
          'kafka-ready',
        )
        // Registered after the application's close, so it runs before it: the close needs the broker.
        context.onTestFinished(() => upBroker(AbortSignal.timeout(60_000)))
        const readiness = async () => (await ready.health.readiness()).outcomes.find(o => o.name === 'kafka')!.status
        expect(await readiness()).toBe('up')

        await stopBroker(context.signal)
        await expect.poll(readiness, { timeout: 60_000, interval: 100 }).toBe('down')
        await upBroker(context.signal)
        await expect.poll(readiness, { timeout: 60_000, interval: 100 }).toBe('up')
      },
    )
  })
})
