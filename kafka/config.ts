import type { AbstractCtor } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import { type Duration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'
import {
  type BeforeDeserializationHook,
  type CompressionAlgorithmValue,
  type ConfluentSchemaRegistry,
  defaultConsumerOptions,
  type Deserializers,
  type Message,
  type MessageToProduce,
  ProduceAcks,
  type Serializers,
} from '@platformatic/kafka'

import {
  type KafkaConnection,
  type KafkaSASLConfig,
  type KafkaTLSConfig,
  type KafkaTLSOptions,
  resolveConnection,
} from './connection.js'
import {
  ErrKafkaIdempotentAcks,
  ErrKafkaInvalidDuration,
  ErrKafkaInvalidOption,
  ErrKafkaInvalidSize,
  ErrKafkaSchemaRegistryConflict,
  type ErrKafkaSend,
} from './errors.js'
import {
  type KafkaErrorDetail,
  type KafkaFailure,
  type KafkaRecordEvent,
  resolveErrorDetail,
} from './observability/observability.js'
import {
  assertBackOff,
  type DeadLetterOptions,
  type ErrorClassifier,
  type KafkaRecoverer,
  type RetryPolicy,
} from './retry/error_handling.js'
import type { RetryStrategy } from './retry/retry.js'
import { type RegistrySerde, registrySerde } from './schema_registry.js'

/**
 * A consumed record handed to a `@KafkaListener` method: the platformatic `Message`. Header values are the bytes sent;
 * a header sent with a null value is present with `undefined`.
 */
export interface KafkaMessage<Value = unknown> extends Omit<
  Message<string | undefined, Value, string, Buffer | undefined>,
  'key'
> {
  /**
   * `undefined` for a record whose key could not be deserialized, and, with the default key deserializer, for one sent
   * without a key.
   */
  key: string | undefined
}

/** A header value a record is sent with: text, sent as UTF-8, or bytes, sent as they are. */
export type KafkaHeaderValue = string | Buffer

/**
 * Commit strategy: when a consumer commits a record. Not to be confused with {@link KafkaProducerAcks}, how many
 * replicas acknowledge a write. `record` (default) commits each record once its listener has succeeded or it has been
 * recovered. `manual` commits when the handler calls `ctx.ack()`. `auto` hands offsets to `@platformatic/kafka`
 * autocommit (see `@KafkaListener` `autocommit`), which commits fetched records before they are handled.
 */
export type KafkaAckMode = 'auto' | 'record' | 'manual'

/**
 * Where a consumer group starts reading a partition that has no committed offset, or whose committed offset is out
 * of range. `earliest` reads it from the start. `latest` reads only what arrives after the consumer positions itself:
 * records produced before that are skipped, and so are records not yet committed when a failed consumer reopens and
 * positions itself again. `fail` fails the consumer, and fails it again on every restart, until an offset is
 * committed.
 */
export type KafkaFallbackMode = 'earliest' | 'latest' | 'fail'

/**
 * Controls auto-creation of the retry/dead-letter topics a non-blocking retry strategy declares. Blocking retry
 * declares none: its dead-letter topic is never created. A dead-letter topic is created only when `deadLetter` publishes
 * to the one the strategy names.
 */
export interface TopicProvisioning {
  /**
   * Create the retry topics a strategy declares, and the dead-letter topic `deadLetter` publishes to, via the `Admin`
   * client at startup. Default `true`.
   */
  autoCreate?: boolean
  /** Partition count for auto-created topics (a strategy's per-topic value wins). Default `1`. */
  partitions?: number
  /** Replication factor for auto-created topics. Unset, the broker's `default.replication.factor` decides. */
  replicas?: number
}

/** A record accepted by the producer/template. */
export interface KafkaOutboundMessage<Value = unknown> extends Omit<
  MessageToProduce<string, Value, string, KafkaHeaderValue | undefined>,
  'metadata'
> {
  /** Names, by id, the schema a schema registry writes the value with. */
  metadata?: { schemas?: { value?: number } }
}

/**
 * Key and value serializers used by the producer. String key, arbitrary value (JSON by default). Headers are always
 * written as UTF-8 keys and their values as given, so the retry and dead-letter headers stay readable.
 */
export type KafkaSerializers = Partial<
  Pick<Serializers<string, any, string, KafkaHeaderValue | undefined>, 'key' | 'value'>
>

/** Key and value deserializers used by consumers. String key, arbitrary value (JSON by default). Headers stay bytes. */
export type KafkaDeserializers = Partial<
  Pick<Deserializers<string, unknown, string, Buffer | undefined>, 'key' | 'value'>
>

/**
 * How many replicas acknowledge a write before a send resolves: `all` (the in-sync replicas, `-1`), `leader` (`1`) or
 * `none` (`0`). Not to be confused with {@link KafkaAckMode}, when a consumer commits.
 */
export type KafkaProducerAcks = 'all' | 'leader' | 'none'

/** A compression codec the producer can write with. */
export type KafkaCompression = CompressionAlgorithmValue

/**
 * Producer settings. Each one left unset keeps the default named on it. A record with a key goes to the partition the
 * Java client picks for that key; one without a key takes its topic's partitions in turn.
 */
export interface KafkaProducerConfig {
  /** Default `all`. `leader` and `none` need `idempotent: false`. */
  acks?: KafkaProducerAcks
  /** Retried sends never write a record twice. Default `true`; needs `acks: 'all'`. */
  idempotent?: boolean
  /** Default `none`. */
  compression?: KafkaCompression
  /** How long a send waits for more records to batch with. Default 0. */
  linger?: Duration
  /**
   * The size of pending sends at which the producer sends them rather than wait `linger` for more. A threshold, not a
   * limit: one send, or what gathers while a request is in flight, can exceed it. Default 16 KiB.
   */
  maxBatchSize?: ByteSize
  /**
   * How many times the producer sends a failed request again before the send rejects. Default 3. `true` retries
   * without end and `false` never retries. As a number, an idempotent producer needs at least 2:
   * `@platformatic/kafka` turns 0 and 1 into retries without end. From the environment write a number: there the
   * text `true` reads as 1 and `false` as 0.
   */
  retries?: number | boolean
  /** How long the producer waits before each retry. Default 1 second. */
  retryDelay?: Duration
  /**
   * How long a send may take, whatever it waits for (`linger`, an earlier request, a retry), before it rejects.
   * Unset: a send has no deadline of its own, and `retries` bounds a request that keeps failing. A request already
   * sent is not taken back, so a send that rejected this way may still be written.
   */
  sendTimeout?: Duration
}

/** Consumer settings, for every consumer of the instance. Each one left unset keeps `@platformatic/kafka`'s default. */
export interface KafkaConsumerConfig {
  /** How long the group waits for a heartbeat before it drops the consumer. Default 60 seconds. */
  sessionTimeout?: Duration
  /** How long the group waits for every member to rejoin during a rebalance. Default 102 seconds. */
  rebalanceTimeout?: Duration
  /** How often the consumer sends a heartbeat; shorter than both timeouts. Default 3 seconds. */
  heartbeatInterval?: Duration
  /** The fewest bytes a fetch waits for. Default 1 byte. */
  fetchMinSize?: ByteSize
  /** The most bytes one fetch returns. Default 50 MiB. */
  fetchMaxSize?: ByteSize
  /** The most bytes one fetch returns from one partition. Default 1 MiB, or `fetchMaxSize` when that is smaller. */
  fetchMaxPartitionSize?: ByteSize
  /** How long the broker may hold a fetch for `fetchMinSize`; 0 answers at once. Default 5 seconds. */
  fetchMaxWait?: Duration
}

/**
 * The data one Kafka instance reads from the application's configuration tree, handed over with
 * `Kafka((k, { config }) => k.config(...))`. It holds settings only: what the instance runs on (serializers, the
 * retry strategy, the error classification, the recoverer, the error hooks, dead-letter options) is set on the builder.
 */
export interface KafkaConfig {
  /** One or more `host:port` bootstrap brokers. */
  brokers: string | readonly string[]
  /** Client identifier reported to the broker. Defaults to `caffeine-kafka`. */
  clientId?: string
  /** SASL credentials for the producer, every consumer and the admin client. */
  sasl?: KafkaSASLConfig
  /** TLS for the producer, every consumer and the admin client: `true` with the system's CAs, or the PEM settings. */
  tls?: boolean | KafkaTLSConfig
  /** Producer settings. */
  producer?: KafkaProducerConfig
  /** Consumer settings. */
  consumer?: KafkaConsumerConfig
  /** Default consumer group id, used by listeners that do not declare their own. */
  groupId?: string
  /** Commit strategy; defaults to `record`. */
  ackMode?: KafkaAckMode
  /** Where a consumer group with no committed offset starts reading; defaults to `earliest`. */
  fallbackMode?: KafkaFallbackMode
  /**
   * How long `stop()` waits for in-flight records and their commits before closing the consumers. After it, the
   * container issues nothing more of its own: records still running stay uncommitted and are redelivered. Closing can
   * still wait for a commit already in flight. Under `ackMode: 'auto'`, the library may already have committed records
   * still running. It waits less when the application's `shutdownTimeout` leaves less, keeping 2 seconds of it to close.
   * Default 20 seconds.
   */
  drainTimeout?: Duration
  /** Instance-default retry policy for failing handlers (blocking retry). Overridable per listener. */
  retry?: RetryPolicy
  /**
   * Auto-creation of the retry topics a non-blocking strategy declares, and of its dead-letter topic when `deadLetter`
   * publishes to it.
   */
  topicProvisioning?: TopicProvisioning
  /**
   * Enables dead-letter recovery (default `${topic}-${groupID}.DLT`). `true` enables the built-in dead-letter
   * recoverer; its options are set with the builder's `deadLetter(...)`. The topic must exist, as the builder's
   * `deadLetter(...)` says.
   */
  deadLetter?: boolean
  /**
   * How many failed deliveries of one record recovery may have before the engine treats the record as recovered and
   * commits it. Unset: under `record` and `manual` ack modes, a record whose recovery fails stays uncommitted until
   * recovery succeeds, and is read again as the builder's `recoverer()` describes.
   *
   * Counted while the record's partition stays with this consumer: a partition it loses starts the count over.
   */
  maxRecoveryFailures?: number
  /**
   * Records of one partition handled at once. Default 1: each partition in offset order, partitions in parallel. Above
   * 1, records with the same key stay in order, and a record without a key waits for every earlier record of its
   * partition and holds back later ones. Under `record` and `manual` ack modes a record is committed only once every
   * earlier record of its partition settled; under `auto` the library commits. A record that leaves for a retry topic
   * no longer holds back later records of its key.
   */
  concurrency?: number
  /**
   * Records a consumer holds ahead of its commits: read and not started, or finished while an earlier record of their
   * partition still runs. Past it the consumer stops reading, which holds back every partition it reads. Default 1024.
   */
  maxBuffered?: number
  /** What a failure's error keeps in this instance's log lines, as {@link KafkaErrorDetail} says. Default `message`. */
  errorDetail?: KafkaErrorDetail
  /** How often each main consumer reports its lag. Unset: not monitored. Each run asks the broker for the topics' end offsets. */
  lagInterval?: Duration
}

/** Normalized configuration the runtime works with — brokers as an array, defaults filled in. */
export interface ResolvedKafkaConfig {
  brokers: string[]
  clientId: string
  /** The library's `sasl` and `tls` options, shared by every client, kept out of anything that prints this object. */
  connection: KafkaConnection
  /** `acks` is the library's number (`-1`, `1` or `0`). */
  producer: {
    acks: number
    idempotent: boolean
    compression: KafkaCompression
    linger?: Duration
    maxBatchSize?: ByteSize
    retries: number | boolean
    retryDelay?: Duration
    sendTimeout?: Duration
  }
  consumer: KafkaConsumerConfig
  groupId?: string
  serializers: KafkaSerializers
  deserializers: KafkaDeserializers
  /** Set when the instance has a schema registry: `serializers.value` and `deserializers.value` are then its own. */
  registry?: RegistrySerde
  ackMode: KafkaAckMode
  fallbackMode: KafkaFallbackMode
  drainTimeout: Duration
  retry?: RetryPolicy
  retryStrategy?: RetryStrategy
  // `partitions` stays optional: unset means "inherit the source topic's partition count" at provisioning time.
  topicProvisioning: { autoCreate: boolean; partitions?: number; replicas?: number }
  deadLetter?: DeadLetterOptions | boolean
  notRetryable?: AbstractCtor<Error>[]
  retryable?: AbstractCtor<Error>[]
  classifier?: ErrorClassifier
  recoverer?: KafkaRecoverer
  maxRecoveryFailures?: number
  concurrency: number
  maxBuffered: number
  errorDetail: KafkaErrorDetail
  /** How long a consumer may stay disconnected from a broker before the instance reports `disconnected`. */
  disconnectGrace: Duration
  lagInterval?: Duration
  onFailure?: (failure: KafkaFailure) => void
  onSendError?: (error: ErrKafkaSend) => void
  wrap?: <T>(event: KafkaRecordEvent, fn: () => T) => T
}

/** Internal: what {@link resolveConfig} reads, the configuration's data and the values set in code on the builder. */
export type KafkaSettings = Omit<KafkaConfig, 'deadLetter' | 'tls'> & {
  tls?: boolean | KafkaTLSOptions
  schemaRegistry?: ConfluentSchemaRegistry<any, any, any, any>
} & Partial<
    Pick<
      ResolvedKafkaConfig,
      | 'deadLetter'
      | 'serializers'
      | 'deserializers'
      | 'retryStrategy'
      | 'notRetryable'
      | 'retryable'
      | 'classifier'
      | 'recoverer'
      | 'onFailure'
      | 'onSendError'
      | 'wrap'
      | 'disconnectGrace'
    >
  >

/**
 * Where a send wrote: a topic's partition, and the offset of the send's first record in it. `offset` is `-1n` when the
 * broker assigned none.
 */
export interface KafkaSendResult {
  topic: string
  partition: number
  offset: bigint
}

/** The producer surface the integration depends on (a narrow view of the platformatic `Producer`). */
export interface ProducerClient {
  /** Resolves one offset per partition written, that of the call's first record there; none when `acks` is `0`. */
  send(options: { messages: KafkaOutboundMessage[]; acks?: number }): Promise<{ offsets?: KafkaSendResult[] }>
  close(force?: boolean): Promise<void>
}

/** A consumed-message stream: async-iterable with an explicit `close` (matches platformatic `MessagesStream`). */
export interface ConsumerStream extends AsyncIterable<KafkaMessage> {
  close(): Promise<void>
  /**
   * Stops fetching further records; the container calls it when a group is paused and when it starts to stop. Optional —
   * fakes may omit it.
   */
  pause?(): void
  /** Fetches again after a `pause()`. Optional — fakes may omit it. */
  resume?(): void
}

/** The consumer surface the integration depends on (a narrow view of the platformatic `Consumer`). */
export interface ConsumerClient {
  consume(options: {
    topics: string[]
    autocommit?: boolean | Duration
    deserializers?: KafkaDeserializers
    /** Runs on each part of a record before the deserializers; an error it gives fails the stream. */
    beforeDeserialization?: BeforeDeserializationHook
    fallbackMode: KafkaFallbackMode
  }): Promise<ConsumerStream>
  close(force?: boolean): Promise<void>
  /**
   * Subscribes to a normalized lifecycle event, to `heartbeat`, a heartbeat the group accepted, or to `lost`, a group
   * membership the client gave up on, whose payload is `{ groupID, error }`. Optional — fakes may omit it.
   */
  on?(event: KafkaConsumerEvent | 'heartbeat' | 'lost', listener: (payload: KafkaConsumerEventPayload) => void): void
  /** Reports the lag of the given topics every `interval`, as `lag` events, until the consumer closes. Optional — fakes may omit it. */
  startLagMonitoring?(topics: string[], interval: Duration): void
}

/** Normalized consumer lifecycle events surfaced by {@link KafkaListenerContainer}. */
export type KafkaConsumerEvent = 'join' | 'leave' | 'rebalance' | 'connect' | 'disconnect' | 'lag'

/** Payload carried by a normalized consumer lifecycle event. */
export interface KafkaConsumerEventPayload {
  groupID: string
  [key: string]: unknown
}

/** A topic to create, for {@link AdminClient.createTopics}. `replicas` unset leaves it to the broker. */
export interface TopicSpec {
  topic: string
  partitions: number
  replicas?: number
}

/** The admin surface the integration depends on (a narrow view of the platformatic `Admin`). */
export interface AdminClient {
  /** Creates topics, ignoring any that already exist; any other failure rejects. */
  createTopics(topics: TopicSpec[]): Promise<void>
  /**
   * Returns the partition count of each named topic that exists (absent when the topic is unknown); a failure to read
   * one rejects. Optional.
   */
  partitionCounts?(topics: string[]): Promise<Map<string, number>>
  close(): Promise<void>
}

/**
 * The client factory seam. The default implementation builds real platformatic clients; tests pass a fake
 * to drive the integration without a broker.
 */
export interface KafkaClients {
  /** `instance` is the name of the Kafka instance the client belongs to. */
  createProducer(config: ResolvedKafkaConfig, instance: string): ProducerClient
  createConsumer(config: ResolvedKafkaConfig, groupID: string, instance: string): ConsumerClient
  /** Creates an admin client for topic provisioning. Optional — fakes/minimal setups may omit it. */
  createAdmin?(config: ResolvedKafkaConfig, instance: string): AdminClient
}

export const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0

const MAX_BUFFERED = 1024
const INT16 = 32_767
const INT32 = 2_147_483_647
const POSITIVE_TIMER = 'is not a positive duration of at most 2147483647ms'
const TIMER = 'is not a duration from 0ms to 2147483647ms'
const ACKS: Record<KafkaProducerAcks, number> = {
  all: ProduceAcks.ALL,
  leader: ProduceAcks.LEADER,
  none: ProduceAcks.NO_RESPONSE,
}

const inRange = (value: number, min: number, max: number): boolean =>
  Number.isFinite(value) && value >= min && value <= max
const isIntegerIn = (value: number, min: number, max: number): boolean =>
  Number.isSafeInteger(value) && value >= min && value <= max

export function checkDuration(
  option: string,
  value: Duration | undefined,
  min: 0 | 'positive',
  solution: string,
): void {
  if (value === undefined) {
    return
  }
  const ok = min === 0 ? inRange(value, 0, MAX_TIMER_DELAY) : value > 0 && inRange(value, 0, MAX_TIMER_DELAY)
  if (!ok) {
    throw new ErrKafkaInvalidDuration(option, value, min === 0 ? TIMER : POSITIVE_TIMER, solution)
  }
}

function checkSize(option: string, value: ByteSize | undefined, min: 0 | 1, solution: string): void {
  if (value !== undefined && !isIntegerIn(value, min, INT32)) {
    const rule =
      min === 0 ? 'is not a size from 0 bytes to 2147483647 bytes' : 'is not a size from 1 byte to 2147483647 bytes'
    throw new ErrKafkaInvalidSize(option, value, rule, solution)
  }
}

/**
 * Checks a partition count a topic is created with, which the wire carries as a 32-bit integer.
 *
 * @throws ErrKafkaInvalidOption when it is not an integer from 1 to 2147483647.
 */
export function checkPartitions(option: string, value: number | undefined, solution: string): void {
  if (value !== undefined && !isIntegerIn(value, 1, INT32)) {
    throw new ErrKafkaInvalidOption(option, value, 'is not an integer from 1 to 2147483647', solution)
  }
}

// The library checks the group timeouts against each other in the consumer constructor, on whole milliseconds, with
// its own defaults for what is unset: the same check here fails start-up with an Err class instead.
function checkGroupTimeouts(consumer: KafkaConsumerConfig): void {
  const session = Math.ceil(consumer.sessionTimeout ?? defaultConsumerOptions.sessionTimeout)
  const rebalance = Math.ceil(consumer.rebalanceTimeout ?? defaultConsumerOptions.rebalanceTimeout)
  const heartbeat = Math.ceil(consumer.heartbeatInterval ?? defaultConsumerOptions.heartbeatInterval)
  if (rebalance < session) {
    throw new ErrKafkaInvalidDuration(
      'consumer.rebalanceTimeout',
      rebalance,
      `is shorter than consumer.sessionTimeout (${session}ms)`,
      'Set consumer.rebalanceTimeout to at least consumer.sessionTimeout',
    )
  }
  // Below the session timeout is below the rebalance timeout too, which is at least the session timeout.
  if (heartbeat >= session) {
    throw new ErrKafkaInvalidDuration(
      'consumer.heartbeatInterval',
      heartbeat,
      `is not shorter than consumer.sessionTimeout (${session}ms)`,
      'Set consumer.heartbeatInterval below consumer.sessionTimeout, such as a third of it',
    )
  }
}

function resolveProducer(producer: KafkaProducerConfig = {}): ResolvedKafkaConfig['producer'] {
  checkDuration('producer.linger', producer.linger, 0, 'Set producer.linger to a duration such as 5 * Millisecond')
  checkSize('producer.maxBatchSize', producer.maxBatchSize, 1, 'Set producer.maxBatchSize to a size such as 16 * KiB')

  const acks = producer.acks ?? 'all'
  const idempotent = producer.idempotent ?? true
  if (idempotent && acks !== 'all') {
    throw new ErrKafkaIdempotentAcks(acks)
  }
  const retries = producer.retries ?? 3
  if (typeof retries !== 'boolean') {
    if (!isIntegerIn(retries, 0, Number.MAX_SAFE_INTEGER)) {
      throw new ErrKafkaInvalidOption(
        'producer.retries',
        retries,
        'is not an integer of at least 0',
        'Set producer.retries to an integer such as 3',
      )
    }
    if (idempotent && retries < 2) {
      throw new ErrKafkaInvalidOption(
        'producer.retries',
        retries,
        'is below 2 on an idempotent producer, which @platformatic/kafka would then retry without end',
        'Set producer.retries to at least 2',
        'Or set producer.idempotent to false',
      )
    }
  }
  checkDuration(
    'producer.retryDelay',
    producer.retryDelay,
    0,
    'Set producer.retryDelay to a duration such as 1 * Second',
  )
  checkDuration(
    'producer.sendTimeout',
    producer.sendTimeout,
    'positive',
    'Set producer.sendTimeout to a positive duration, such as 2 * Minute',
  )

  return {
    acks: ACKS[acks],
    idempotent,
    compression: producer.compression ?? 'none',
    linger: producer.linger,
    maxBatchSize: producer.maxBatchSize,
    retries,
    retryDelay: producer.retryDelay,
    sendTimeout: producer.sendTimeout,
  }
}

function resolveConsumer(consumer: KafkaConsumerConfig = {}): KafkaConsumerConfig {
  const timeouts = [
    ['consumer.sessionTimeout', consumer.sessionTimeout, 'such as 45 * Second'],
    ['consumer.rebalanceTimeout', consumer.rebalanceTimeout, 'such as 60 * Second'],
    ['consumer.heartbeatInterval', consumer.heartbeatInterval, 'such as 3 * Second'],
  ] as const
  for (const [option, value, example] of timeouts) {
    checkDuration(option, value, 'positive', `Set ${option} to a positive duration, ${example}`)
  }

  // 0 asks for an immediate answer.
  checkDuration(
    'consumer.fetchMaxWait',
    consumer.fetchMaxWait,
    0,
    'Set consumer.fetchMaxWait to a duration such as 500 * Millisecond',
  )
  checkGroupTimeouts(consumer)

  checkSize('consumer.fetchMinSize', consumer.fetchMinSize, 0, 'Set consumer.fetchMinSize to a size such as 1 * KiB')
  checkSize('consumer.fetchMaxSize', consumer.fetchMaxSize, 1, 'Set consumer.fetchMaxSize to a size such as 50 * MiB')
  checkSize(
    'consumer.fetchMaxPartitionSize',
    consumer.fetchMaxPartitionSize,
    1,
    'Set consumer.fetchMaxPartitionSize to a size such as 1 * MiB',
  )

  return { ...consumer }
}

function resolveTopicProvisioning(provisioning: TopicProvisioning = {}): ResolvedKafkaConfig['topicProvisioning'] {
  const { replicas, partitions } = provisioning
  if (replicas !== undefined && !isIntegerIn(replicas, 1, INT16)) {
    throw new ErrKafkaInvalidOption(
      'topicProvisioning.replicas',
      replicas,
      'is not an integer from 1 to 32767',
      "Set topicProvisioning replicas to an integer such as 3, or leave it unset for the broker's default",
    )
  }
  checkPartitions(
    'topicProvisioning.partitions',
    partitions,
    'Set topicProvisioning partitions to an integer such as 3',
  )
  return {
    autoCreate: provisioning.autoCreate ?? true,
    // Left undefined when the user did not set it, so provisioning inherits the source topic's partition count.
    partitions,
    // Left undefined when the user did not set it, so the broker's default replication factor applies.
    replicas,
  }
}

function resolveRegistry(config: KafkaSettings): RegistrySerde | undefined {
  if (config.schemaRegistry === undefined) {
    return undefined
  }
  if (config.serializers?.value !== undefined) {
    throw new ErrKafkaSchemaRegistryConflict('serializers')
  }
  if (config.deserializers?.value !== undefined) {
    throw new ErrKafkaSchemaRegistryConflict('deserializers')
  }
  return registrySerde(config.schemaRegistry)
}

/**
 * Normalizes user config: brokers to an array, a default client id, default (string/JSON) serializers, the connection
 * security, and the producer and consumer settings.
 *
 * @throws ErrKafkaInvalidDuration when a duration is out of its range, or the consumer's timeouts are out of order.
 * @throws ErrKafkaInvalidSize when a size is out of its range.
 * @throws ErrKafkaInvalidOption when a count is out of its range.
 * @throws ErrKafkaIdempotentAcks when the producer is idempotent and `acks` is not `all`.
 * @throws ErrKafkaInvalidTLS when a TLS value and its file are both set, or a file cannot be read.
 * @throws ErrKafkaSchemaRegistryConflict when a schema registry and a value serializer or deserializer are both set.
 */
export function resolveConfig(
  config: KafkaSettings,
  defaults: {
    serializers: KafkaSerializers
    deserializers: KafkaDeserializers
  },
): ResolvedKafkaConfig {
  const brokers = typeof config.brokers === 'string' ? [config.brokers] : [...config.brokers]

  const disconnectGrace = config.disconnectGrace ?? 10 * Second
  checkDuration('disconnectGrace', disconnectGrace, 0, 'Set disconnectGrace to a duration such as 10 * Second')

  const drainTimeout = config.drainTimeout ?? 20 * Second
  checkDuration(
    'drainTimeout',
    drainTimeout,
    'positive',
    'Set drainTimeout to a positive duration, such as 20 * Second',
  )

  assertBackOff(config.retry?.backoff, 'retry.backoff')

  const { maxRecoveryFailures } = config
  if (maxRecoveryFailures !== undefined && !isPositiveInteger(maxRecoveryFailures)) {
    throw new ErrKafkaInvalidOption(
      'maxRecoveryFailures',
      maxRecoveryFailures,
      'is not a positive integer',
      'Set maxRecoveryFailures to a positive integer, such as k.maxRecoveryFailures(5)',
    )
  }

  const concurrency = config.concurrency ?? 1
  if (!isPositiveInteger(concurrency)) {
    throw new ErrKafkaInvalidOption(
      'concurrency',
      concurrency,
      'is not a positive integer',
      'Set concurrency to a positive integer, such as k.concurrency(4)',
    )
  }

  checkDuration(
    'lagInterval',
    config.lagInterval,
    'positive',
    'Set lagInterval to a positive duration, such as 30 * Second',
  )

  const maxBuffered = config.maxBuffered ?? MAX_BUFFERED
  if (!isPositiveInteger(maxBuffered)) {
    throw new ErrKafkaInvalidOption(
      'maxBuffered',
      maxBuffered,
      'is not a positive integer',
      'Set maxBuffered to a positive integer, such as k.maxBuffered(2048)',
    )
  }

  const producer = resolveProducer(config.producer)
  const consumer = resolveConsumer(config.consumer)
  const topicProvisioning = resolveTopicProvisioning(config.topicProvisioning)
  const connection = resolveConnection({ sasl: config.sasl, tls: config.tls })
  const registry = resolveRegistry(config)

  return {
    brokers,
    clientId: config.clientId ?? 'caffeine-kafka',
    connection,
    producer,
    consumer,
    groupId: config.groupId,
    serializers: {
      ...defaults.serializers,
      ...config.serializers,
      ...(registry === undefined ? {} : { value: registry.serializer }),
    },
    deserializers: {
      ...defaults.deserializers,
      ...config.deserializers,
      ...(registry === undefined ? {} : { value: registry.deserializer }),
    },
    registry,
    ackMode: config.ackMode ?? 'record',
    fallbackMode: config.fallbackMode ?? 'earliest',
    drainTimeout,
    retry: config.retry,
    retryStrategy: config.retryStrategy,
    topicProvisioning,
    deadLetter: config.deadLetter,
    notRetryable: config.notRetryable,
    retryable: config.retryable,
    classifier: config.classifier,
    recoverer: config.recoverer,
    maxRecoveryFailures,
    concurrency,
    maxBuffered,
    errorDetail: resolveErrorDetail(config.errorDetail),
    disconnectGrace,
    lagInterval: config.lagInterval,
    onFailure: config.onFailure,
    onSendError: config.onSendError,
    wrap: config.wrap,
  }
}
