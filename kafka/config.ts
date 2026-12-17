import type { Ctor } from '@caffeinejs/di'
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
 * A consumed record handed to a `@KafkaListener` method. Alias of the platformatic `Message`. Header values are the
 * bytes sent; a header sent with a null value is present with `undefined`.
 */
export type KafkaMessage<Value = unknown> = Message<string, Value, string, Buffer | undefined>

/** A header value a record is sent with: text, sent as UTF-8, or bytes, sent as they are. */
export type KafkaHeaderValue = string | Buffer

/**
 * Commit strategy: when a consumer commits a record. Not to be confused with {@link KafkaProducerAcks}, how many
 * replicas acknowledge a write. `record` (default) commits each record once every listener on it has succeeded or been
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

/** A record whose key or value could not be deserialized, with the bytes of both. */
export interface DeserializationErrorRecord {
  topic: string
  partition: number
  offset: bigint
  /** The part that could not be deserialized. The value is not tried once the key failed. */
  payloadType: 'key' | 'value'
  rawKey?: Buffer
  rawValue?: Buffer
  headers?: Map<string, Buffer | undefined>
}

/** Handles a record whose key/value could not be deserialized. Runs instead of the listener. */
export type DeserializationErrorHandler = (error: unknown, record: DeserializationErrorRecord) => void | Promise<void>

/** Controls auto-creation of the retry/dead-letter topics a non-blocking retry strategy declares. */
export interface TopicProvisioning {
  /** Create declared retry/DLT topics via the `Admin` client at startup. Default `true`. */
  autoCreate?: boolean
  /** Partition count for auto-created topics (a strategy's per-topic value wins). Default `1`. */
  partitions?: number
  /** Replication factor for auto-created topics. Unset, the broker's `default.replication.factor` decides. */
  replicas?: number
}

/** A record accepted by the producer/template. */
export type KafkaOutboundMessage<Value = unknown> = MessageToProduce<
  string,
  Value,
  string,
  KafkaHeaderValue | undefined
>

/**
 * Key and value serializers used by the producer. String key, arbitrary value (JSON by default). Headers are always
 * written as UTF-8 keys and their values as given, so the retry and dead-letter headers stay readable.
 */
export type KafkaSerializers = Partial<
  Pick<Serializers<string, unknown, string, KafkaHeaderValue | undefined>, 'key' | 'value'>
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

/** Producer settings. Each one left unset keeps the default named on it. */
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
}

/** Consumer settings, for every consumer of the instance. Each one left unset keeps `@platformatic/kafka`'s default. */
export interface KafkaConsumerConfig {
  /** How long the group waits for a heartbeat before it drops the consumer. Default 60 seconds. */
  sessionTimeout?: Duration
  /**
   * How long the group waits for every member to rejoin during a rebalance. Default 102 seconds. Once set, a request
   * may take that long, and 30 seconds more, before the client gives up on it.
   */
  rebalanceTimeout?: Duration
  /** How often the consumer sends a heartbeat; shorter than both timeouts. Default 3 seconds. */
  heartbeatInterval?: Duration
  /** The fewest bytes a fetch waits for. Default 1 byte. */
  fetchMinSize?: ByteSize
  /** The most bytes one fetch returns. Default 50 MiB. */
  fetchMaxSize?: ByteSize
  /** The most bytes one fetch returns from one partition. Default 1 MiB, or `fetchMaxSize` when that is smaller. */
  fetchMaxPartitionSize?: ByteSize
  /**
   * How long the broker may hold a fetch for `fetchMinSize`; 0 answers at once. Default 5 seconds. Once set, a request
   * may take that long, and 30 seconds more, before the client gives up on it.
   */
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
  /** Auto-creation of the retry/dead-letter topics a non-blocking strategy declares. */
  topicProvisioning?: TopicProvisioning
  /**
   * Enables dead-letter recovery (default `${topic}-${groupId}.DLT`). `true` enables the built-in dead-letter
   * recoverer; its options are set with the builder's `deadLetter(...)`.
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
   * no longer holds back later records of its key. Every listener of a group must resolve to the same value.
   */
  concurrency?: number
  /**
   * Records a consumer holds ahead of its commits: read and not started, or finished while an earlier record of their
   * partition still runs. Past it the consumer stops reading, which holds back every partition it reads. Default 1024.
   * Every listener of a group must resolve to the same value.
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
  notRetryable?: Ctor<Error>[]
  retryable?: Ctor<Error>[]
  classifier?: ErrorClassifier
  recoverer?: KafkaRecoverer
  onDeserializationError?: DeserializationErrorHandler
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
      | 'onDeserializationError'
      | 'onFailure'
      | 'onSendError'
      | 'wrap'
      | 'disconnectGrace'
    >
  >

/** The producer surface the integration depends on (a narrow view of the platformatic `Producer`). */
export interface ProducerClient {
  send(options: { messages: KafkaOutboundMessage[]; acks?: number }): Promise<unknown>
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
   * Subscribes to a normalized lifecycle event, or to `heartbeat`, a heartbeat the group accepted. Optional — fakes may
   * omit it.
   */
  on?(event: KafkaConsumerEvent | 'heartbeat', listener: (payload: KafkaConsumerEventPayload) => void): void
  /** Reports the lag of the given topics every `interval`, as `lag` events, until the consumer closes. Optional — fakes may omit it. */
  startLagMonitoring?(topics: string[], interval: Duration): void
}

/** Normalized consumer lifecycle events surfaced by {@link KafkaListenerContainer}. */
export type KafkaConsumerEvent = 'join' | 'leave' | 'rebalance' | 'connect' | 'disconnect' | 'lag'

/** Payload carried by a normalized consumer lifecycle event. */
export interface KafkaConsumerEventPayload {
  groupId: string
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
  createConsumer(config: ResolvedKafkaConfig, groupId: string, instance: string): ConsumerClient
  /** Creates an admin client for topic provisioning. Optional — fakes/minimal setups may omit it. */
  createAdmin?(config: ResolvedKafkaConfig, instance: string): AdminClient
}

export const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0

const MAX_BUFFERED = 1024
const INT16 = 32_767
const INT32 = 2_147_483_647
const POSITIVE_TIMER = 'is not a positive duration of at most 2147483647ms'
/**
 * How much longer than the broker may hold a request the client waits for its answer: the broker holds a fetch up to
 * `fetchMaxWait` and a group join up to `rebalanceTimeout`, and the client must not give up on either before then.
 */
export const REQUEST_MARGIN = 30 * Second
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

function checkDuration(option: string, value: Duration | undefined, min: 0 | 'positive', solution: string): void {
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

  return {
    acks: ACKS[acks],
    idempotent,
    compression: producer.compression ?? 'none',
    linger: producer.linger,
    maxBatchSize: producer.maxBatchSize,
  }
}

function resolveConsumer(consumer: KafkaConsumerConfig = {}): KafkaConsumerConfig {
  const timeouts = [
    ['consumer.sessionTimeout', consumer.sessionTimeout, 'such as 45 * Second'],
    ['consumer.heartbeatInterval', consumer.heartbeatInterval, 'such as 3 * Second'],
  ] as const
  for (const [option, value, example] of timeouts) {
    checkDuration(option, value, 'positive', `Set ${option} to a positive duration, ${example}`)
  }

  // The request timeout above a rebalance or fetch wait must still fit a timer.
  const longestWait = MAX_TIMER_DELAY - REQUEST_MARGIN
  const { rebalanceTimeout, fetchMaxWait } = consumer
  if (rebalanceTimeout !== undefined && !(rebalanceTimeout > 0 && inRange(rebalanceTimeout, 0, longestWait))) {
    throw new ErrKafkaInvalidDuration(
      'consumer.rebalanceTimeout',
      rebalanceTimeout,
      `is not a positive duration of at most ${longestWait}ms`,
      'Set consumer.rebalanceTimeout to a positive duration, such as 60 * Second',
    )
  }
  // 0 asks for an immediate answer.
  if (fetchMaxWait !== undefined && !inRange(fetchMaxWait, 0, longestWait)) {
    throw new ErrKafkaInvalidDuration(
      'consumer.fetchMaxWait',
      fetchMaxWait,
      `is not a duration from 0ms to ${longestWait}ms`,
      'Set consumer.fetchMaxWait to a duration such as 500 * Millisecond',
    )
  }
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
    onDeserializationError: config.onDeserializationError,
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
