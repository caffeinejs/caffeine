import type { AbstractCtor } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import { type Duration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'
import {
  type BaseOptions,
  type BeforeDeserializationHook,
  type CompressionAlgorithmValue,
  type ConfluentSchemaRegistry,
  defaultConsumerOptions,
  type Deserializers,
  type GroupPartitionsAssigner,
  type GroupPartitionsAssignerTopicsSelector,
  type GroupProtocolsMetadataCallback,
  type GroupProtocolSubscription,
  type GroupProtocolValue,
  idProperty,
  type Message,
  type MessageToProduce,
  ProduceAcks,
  type Producer,
  type ProducerStreamReportModeValue,
  type Serializers,
} from '@platformatic/kafka'

import {
  type KafkaConnection,
  type KafkaSASLConfig,
  type KafkaSASLOptions,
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
import type { KafkaHeaderMapper } from './header_mapper.js'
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
 * A consumed record handed to a `@KafkaListener` method: the platformatic `Message`. A header sent with a null value is
 * present with `undefined`.
 */
export interface KafkaMessage<Value = unknown, HeaderValue = Buffer, Key = string> extends Omit<
  Message<Key | undefined, Value, string, Buffer | undefined>,
  'key' | 'headers'
> {
  /**
   * `undefined` for a record whose key could not be deserialized, and, unless a deserializer of your own reads it, for
   * one sent without a key.
   */
  key: Key | undefined
  /** The bytes sent, or what the `read` of `k.headerMapper(...)` made of them. `headerEntries` always holds the bytes. */
  headers: Map<string, HeaderValue | undefined>
}

/** A header value a record is sent with: text, sent as UTF-8, or bytes, sent as they are. */
export type KafkaHeaderValue = string | Buffer

/**
 * When a consumer commits a record: `record`, once it is handled or recovered; `manual`, once `ctx.ack()` is called or
 * it is recovered; `auto`, on the library's autocommit, which can commit records before they are handled and so lose
 * them.
 */
export type KafkaAckMode = 'auto' | 'record' | 'manual'

/**
 * Where a group starts a partition that has no valid committed offset: at its start, its end, the first record no older
 * than `fallbackDuration`, or nowhere, failing the consumer. `latest` and `duration` can skip records nobody handled.
 */
export type KafkaFallbackMode = 'earliest' | 'latest' | 'duration' | 'fail'

/**
 * Creation at start-up of the retry topics a retry strategy declares, and of its dead-letter topic when `deadLetter`
 * publishes to it. Blocking retry declares none, so create its dead-letter topic yourself.
 */
export interface TopicProvisioning {
  /** Creates those topics at start-up. Default `true`. */
  autoCreate?: boolean
  /**
   * Partition count of the created topics; a retry strategy can set another for its retry topics. Unset: the count of
   * the source topic.
   */
  partitions?: number
  /** Replication factor of the created topics. Unset: the broker's default. */
  replicas?: number
}

/** A record accepted by the `KafkaProducer`. */
export interface KafkaOutboundMessage<Value = unknown, HeaderValue = KafkaHeaderValue, Key = string> extends Omit<
  MessageToProduce<Key, Value, string, HeaderValue | undefined>,
  'metadata'
> {
  /** Names, by id, the schemas a schema registry writes the key and the value with. */
  metadata?: { schemas?: { key?: number; value?: number } }
}

/** Key and value serializers of the producer. Headers never go through them. */
export type KafkaSerializers = Partial<
  Pick<Serializers<string, any, string, KafkaHeaderValue | undefined>, 'key' | 'value'>
>

/** Key and value deserializers of the consumers. Headers never go through them. */
export type KafkaDeserializers = Partial<
  Pick<Deserializers<string, unknown, string, Buffer | undefined>, 'key' | 'value'>
>

/** How many replicas acknowledge a write before a send resolves: all the in-sync ones, the leader alone, or none. */
export type KafkaProducerAcks = 'all' | 'leader' | 'none'

export type KafkaCompression = CompressionAlgorithmValue

export interface KafkaProducerConfig {
  /** Default `all`. `leader` and `none` need `idempotent: false`. */
  acks?: KafkaProducerAcks
  /** Keeps a request the producer retries from being written twice. Default `true`; needs `acks: 'all'`. */
  idempotent?: boolean
  /** Default `none`. */
  compression?: KafkaCompression
  /** How long a send waits for more records to batch with. Default 0. */
  linger?: Duration
  /** The size of pending records that ends the `linger` wait early; it does not limit a request. Default 16 KiB. */
  maxBatchSize?: ByteSize
  /**
   * How many times a failed request is sent again: `true` is without end, `false` is never. Default 3; an idempotent
   * producer refuses 0 and 1.
   */
  retries?: number | boolean
  /** How long the producer waits before each retry. Default 1 second. */
  retryDelay?: Duration
  /** How long a send may take in all before it rejects; its records may still be written. Unset: no deadline. */
  sendTimeout?: Duration
  /**
   * Lets the broker create a missing topic that a send names, retry and dead-letter forwards included, when the broker
   * allows it. Default `false`: such a send rejects.
   */
  autocreateTopics?: boolean
  /** Sends a record again after refreshing the metadata when its partition moved to another broker. Default `true`. */
  repeatOnStaleMetadata?: boolean
  /** The most unwritten records a producer holds; a send that would pass it rejects. Unset: no limit. */
  maxBufferedMessages?: number
  /**
   * The largest size of unwritten records a producer holds; unset, there is no limit. Keep it well above the largest
   * record you consume, or forwarding that record to a retry or dead-letter topic fails.
   */
  maxBufferedSize?: ByteSize
  /**
   * Keeps the records of a partition in the order they were sent, which an idempotent producer always does. Default
   * `false`.
   */
  orderedSends?: boolean
}

/** Consumer settings of an instance, or of one `@KafkaListener` over its instance's. */
export interface KafkaConsumerConfig {
  /** How long the group waits for a heartbeat before it drops the consumer. Default 60 seconds. */
  sessionTimeout?: Duration
  /**
   * How long the group waits for every member to rejoin during a rebalance. Default 102 seconds, or `sessionTimeout`
   * with `waitForPendingCommitsOnRebalance`.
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
  /** How long the broker may hold a fetch for `fetchMinSize`; 0 answers at once. Default 5 seconds. */
  fetchMaxWait?: Duration
  /** The rack this application runs in, so that a broker can have it read from a replica nearby. */
  clientRack?: string
  /** Checks the checksum of every batch read, and fails the consumer on a mismatch. Default `false`. */
  checkCrcs?: boolean
  /**
   * Lets the broker create a topic a listener reads and that does not exist, when the broker allows it
   * (`auto.create.topics.enable`). Default `false`.
   */
  autocreateTopics?: boolean
  /** How long a consumer waits before it fetches again from a partition whose fetch failed. Default 500 milliseconds. */
  fetchErrorBackoff?: Duration
  /**
   * Keeps the consumer reading when a fetch runs out of retries on a retriable error, where it would otherwise fail and
   * reopen. Default `false`.
   */
  recoverFetchErrors?: boolean
  /**
   * `read_committed` (default) hands a listener the records of committed transactions and those written outside one.
   * `read_uncommitted` also hands it those of open and aborted transactions.
   */
  isolationLevel?: 'read_committed' | 'read_uncommitted'
  /** How many records wait in the library's stream, on top of `maxBuffered`. Default 1024. */
  highWaterMark?: number
  /** How long a commit waits for others, so that one request sends them together. Default 0; unused with autocommit. */
  commitLinger?: Duration
  /**
   * Reads a partition kept through a rebalance on from its position, not from its committed offset. Default `false`;
   * with it, a consumer its group dropped and took back may handle again what another one handled meanwhile.
   */
  keepPositionsOnRebalance?: boolean
  /**
   * Makes a rebalance wait, for a bounded time, for the records already read to be committed, so that their next owner
   * does not handle them again. Default `false`; a record slow to commit holds the rebalance up.
   */
  waitForPendingCommitsOnRebalance?: boolean
  /**
   * How long heartbeats may go unanswered before the `consumer:heartbeat:stalled` event. Default: the rebalance
   * timeout.
   */
  heartbeatStallTimeout?: Duration
  /**
   * How long closing a consumer waits to leave its group. Unset: as long as the request takes; at 0 the group keeps the
   * member until its session expires.
   */
  leaveGroupTimeout?: Duration
  /**
   * Who assigns the partitions of the group: `classic` (default), its members; `consumer`, the broker, from Kafka 4.0
   * on. The README lists the settings that `consumer` ignores.
   */
  groupProtocol?: GroupProtocolValue
  /**
   * The broker's assignor with `groupProtocol: 'consumer'`, such as `uniform` or `range`. Unset: the broker's default.
   */
  groupRemoteAssignor?: string
  /**
   * Makes the consumer a static member of its group, which gets its partitions back after a short restart. The id must
   * differ between the group's running consumers and stay the same across restarts.
   */
  groupInstanceId?: string
  /**
   * The assignors the consumer offers, in order of preference. Default `roundrobin`; the members of a group must share
   * one.
   */
  protocols?: readonly GroupProtocolSubscription[]
  /**
   * Above 0, a consumer that lost its group joins it again after this wait, where it would otherwise close and reopen.
   * Until it has joined, it may be handed records another consumer now owns.
   */
  groupLostRejoinDelay?: Duration
}

/**
 * What `k.consumer(...)` and the `consumer` of `@KafkaListener` take: {@link KafkaConsumerConfig}, and what only code
 * can give.
 */
export interface KafkaConsumerOptions extends KafkaConsumerConfig {
  /**
   * Assigns the partitions to the members, in place of the built-in assignor. Under `cooperative-sticky`, never give a
   * member a partition another one still owns, or both read it.
   */
  partitionAssigner?: GroupPartitionsAssigner
  /** Picks the topics whose partitions `partitionAssigner` assigns. Used only with it. */
  partitionAssignerTopicsSelector?: GroupPartitionsAssignerTopicsSelector
  /** Its bytes replace the `metadata` of every protocol. */
  protocolsMetadata?: GroupProtocolsMetadataCallback
  /** Sent by the group's leader with each member's assignment. */
  assignmentUserData?: Buffer
}

/** TCP keep-alive of a broker connection. The system counts in whole seconds: less than one keeps its own default. */
export interface KafkaKeepAlive {
  /** How long a connection is idle before the first probe. */
  initialDelay?: Duration
  /** How long between probes. */
  interval?: Duration
  /** How many probes go unanswered before the connection is dropped. */
  count?: number
}

/** Settings of every client of the instance: the producer, each consumer and the admin client. */
export interface KafkaClientConfig {
  /**
   * How long a broker may take to complete a send or an admin request. Default 5 seconds; keep it below
   * `requestTimeout`.
   */
  timeout?: Duration
  /** How long a connection to a broker may take, its TLS and SASL handshakes included. Default 5 seconds. */
  connectTimeout?: Duration
  /** How long a client waits for a broker's answer, and longer for a fetch or a group join. Default 30 seconds. */
  requestTimeout?: Duration
  /** Requests in flight on one connection. Default 5; an idempotent producer always uses 1. */
  maxInflights?: number
  /**
   * The largest answer a client accepts; a larger one fails its requests. Unset: no limit; keep it well above
   * `consumer.fetchMaxSize`.
   */
  maxResponseSize?: ByteSize
  /** Unset: off. */
  keepAlive?: KafkaKeepAlive
  /** How long a connection stays idle before it is closed. Unset or 0: never closed for being idle. */
  connectionsMaxIdle?: Duration
  /** Waits for a socket's write buffer to drain before writing more. Default `false`. */
  handleBackPressure?: boolean
  /** How long topic metadata is reused before it is read again. Default 5 seconds. */
  metadataMaxAge?: Duration
  /** How long a broker no longer in the metadata is still tried when no other answers. Default 1 hour. */
  knownBrokersMaxAge?: Duration
  /** How many of those brokers are kept. Default 10. */
  maxAbsentKnownBrokers?: number
  /** How many errors of a retried operation its final error keeps. Default 10. */
  maxRetryErrors?: number
  /**
   * How many times a consumer or the admin client sends a failed request again: `true` is without end, `false` is
   * never. Default 3; the producer has `producer.retries`.
   */
  retries?: number | boolean
  /** How long a client waits before each retry; `producer.retryDelay` wins for the producer. Default 1 second. */
  retryDelay?: Duration
  /**
   * Has `@platformatic/kafka` check the options of every call. Default `false`; with it, a send whose value is
   * `undefined` is refused.
   */
  strict?: boolean
}

/** What `k.client(...)` takes: {@link KafkaClientConfig}, and what only code can give. */
export interface KafkaClientOptions extends KafkaClientConfig {
  /** Opens the connection to a broker, such as through a proxy. With `tls` it returns a plain socket. */
  socketFactory?: BaseOptions['socketFactory']
  /** Where `@platformatic/kafka` registers its own Prometheus metrics: a `prom-client` module and registry. */
  metrics?: BaseOptions['metrics']
  /** The version of a Kafka API to use, by API key, in place of the newest both sides support. */
  apiVersions?: BaseOptions['apiVersions']
}

/**
 * The settings one Kafka instance reads from the application's configuration tree, handed over with `Kafka((k, { config
 * }) => k.config(...))`.
 */
export interface KafkaConfig {
  /** One or more `host:port` bootstrap brokers. */
  brokers: string | readonly string[]
  /** Client identifier reported to the broker. Defaults to `caffeine-kafka`. */
  clientId?: string
  /** SASL credentials, or a token, for the producer, every consumer and the admin client. */
  sasl?: KafkaSASLConfig
  /** TLS for the producer, every consumer and the admin client: `true` with the system's CAs, or the PEM settings. */
  tls?: boolean | KafkaTLSConfig
  /**
   * The server name sent to a broker over TLS and checked against its certificate. Default `true`, the broker's host
   * name; `false` sends none.
   */
  tlsServerName?: string | boolean
  producer?: KafkaProducerConfig
  consumer?: KafkaConsumerConfig
  client?: KafkaClientConfig
  /** Default consumer group id, used by listeners that do not declare their own. */
  groupId?: string
  /** Commit strategy; defaults to `record`. */
  ackMode?: KafkaAckMode
  /** Where a consumer group with no committed offset starts reading; defaults to `earliest`. */
  fallbackMode?: KafkaFallbackMode
  /**
   * How old the first record read may be under `fallbackMode: 'duration'`, which needs it. Refused with another mode.
   */
  fallbackDuration?: Duration
  /**
   * How long a stop waits for running records and their commits. Default 20 seconds, or less when the application's
   * `shutdownTimeout` leaves less.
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
   * Publishes a record that ran out of retries to a dead-letter topic, `${topic}-${groupID}.DLT` by default. Without
   * this or a recoverer, the record is logged and skipped.
   */
  deadLetter?: boolean
  /** How many times recovery of one record may fail before the record is skipped, and so lost. Unset: no limit. */
  maxRecoveryFailures?: number
  /**
   * How many records of one partition are handled at once. Default 1; above it, records with different keys can
   * overtake each other.
   */
  concurrency?: number
  /** How many records a consumer may hold ahead of its commits before it stops reading. Default 1024. */
  maxBuffered?: number
  /** What a failure's error keeps in this instance's log lines, as {@link KafkaErrorDetail} says. Default `message`. */
  errorDetail?: KafkaErrorDetail
  /** How often each main consumer reports its lag; the consumers of retry topics never do. Unset: not measured. */
  lagInterval?: Duration
}

/** Normalized configuration the runtime works with — brokers as an array, defaults filled in. */
export interface ResolvedKafkaConfig {
  brokers: string[]
  clientId: string
  /**
   * The library's `sasl`, `tls` and `tlsServerName` options, shared by every client, kept out of anything that prints
   * this object.
   */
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
    autocreateTopics?: boolean
    repeatOnStaleMetadata?: boolean
    maxBufferedMessages?: number
    maxBufferedSize?: ByteSize
    orderedSends?: boolean
  }
  consumer: KafkaConsumerOptions
  client: KafkaClientOptions
  groupId?: string
  serializers: KafkaSerializers
  deserializers: KafkaDeserializers
  headerMapper?: KafkaHeaderMapper<any>
  /** Set when the instance has a schema registry: what it provides is then in `serializers` and `deserializers`. */
  registry?: RegistrySerde
  ackMode: KafkaAckMode
  fallbackMode: KafkaFallbackMode
  fallbackDuration?: Duration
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
export type KafkaSettings = Omit<KafkaConfig, 'deadLetter' | 'sasl' | 'tls' | 'client' | 'consumer'> & {
  sasl?: KafkaSASLOptions
  tls?: boolean | KafkaTLSOptions
  client?: KafkaClientOptions
  consumer?: KafkaConsumerOptions
  schemaRegistry?: ConfluentSchemaRegistry<any, any, any, any>
  schemaRegistryKeys?: boolean
} & Partial<
    Pick<
      ResolvedKafkaConfig,
      | 'deadLetter'
      | 'serializers'
      | 'deserializers'
      | 'headerMapper'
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

/** Internal: the library's producer, with the generics the package pins. */
export type LibraryProducer = Producer<string, unknown, string, KafkaHeaderValue | undefined>

/** Settings of one send. Each one left unset keeps the instance's producer setting of the same name. */
export interface KafkaProduceOptions {
  /** How many replicas acknowledge the send. `leader` and `none` need `idempotent: false`. */
  acks?: KafkaProducerConfig['acks']
  /** Keeps a request the producer retries from being written twice. Needs `acks: 'all'`. */
  idempotent?: boolean
  /** The codec the send's records are compressed with. */
  compression?: KafkaProducerConfig['compression']
  /** How long the send may take before it rejects; its records may still be written. Must be above 0. */
  sendTimeout?: Duration
  /** Lets the broker create a topic the send names and that does not exist, when the broker allows it. */
  autocreateTopics?: boolean
  /** Sends a record again after refreshing the metadata when its partition moved to another broker. */
  repeatOnStaleMetadata?: boolean
}

/** What {@link KafkaProducer.asStream} takes: the settings of each batch's send, and how the stream batches. */
export interface KafkaProducerStreamOptions extends KafkaProduceOptions {
  /** Records the stream holds before a write waits. Default `batchSize`. */
  highWaterMark?: number
  /**
   * Most records in one batch. Default 100; it counts records, not bytes, and the broker refuses a batch larger than
   * the topic's `max.message.bytes`.
   */
  batchSize?: number
  /** How long a batch waits for more records. Default 10 milliseconds. */
  batchTime?: Duration
  /** Which `delivery-report` events the stream emits: none, one per batch, or one per record. Default `none`. */
  reportMode?: ProducerStreamReportModeValue
}

/** The stream of records a consumer reads. */
export interface ConsumerStream extends AsyncIterable<KafkaMessage> {
  close(): Promise<void>
  /** Stops fetching further records. Optional: fakes may omit it. */
  pause?(): void
  /** Fetches again after a `pause()`. Optional: fakes may omit it. */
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
   * Subscribes to an event of the consumer or of the streams it opens; a stream event reaches only a listener
   * subscribed before `consume()`. Optional: fakes may omit it.
   */
  on?(
    event: KafkaConsumerEvent | 'consumer:heartbeat:end' | 'lost' | 'assignments',
    listener: (payload: KafkaConsumerEventPayload) => void,
  ): void
  /** Reports the lag of the given topics every `interval`, as `consumer:lag` events. Optional: fakes may omit it. */
  startLagMonitoring?(topics: string[], interval: Duration): void
}

/** Internal: the `@platformatic/kafka` consumer events {@link KafkaListenerContainer} forwards. */
export const CONSUMER_EVENTS = [
  'consumer:group:join',
  'consumer:group:leave',
  'consumer:group:rebalance',
  'client:broker:connect',
  'client:broker:disconnect',
  'consumer:lag',
  'consumer:heartbeat:stalled',
  'consumer:rejoin',
  'consumer:group:commit:skipped',
  'consumer:group:autocommit:error',
  'consumer:lag:error',
] as const

/** Internal: the events of the streams a consumer opens that {@link KafkaListenerContainer} forwards. */
export const STREAM_EVENTS = ['offsetRecovered', 'partitionError', 'fetchError', 'topicDeleted'] as const

/** The `@platformatic/kafka` events a {@link KafkaListenerContainer} forwards, under the library's own names. */
export type KafkaConsumerEvent = (typeof CONSUMER_EVENTS)[number] | (typeof STREAM_EVENTS)[number]

/**
 * Payload of a forwarded event: the consumer's group, and under `detail` the library's own payload, `undefined` for an
 * event that has none.
 */
export interface KafkaConsumerEventPayload {
  groupID: string
  [key: string]: unknown
}

/** A topic to create; `replicas` unset leaves it to the broker. */
export interface TopicSpec {
  topic: string
  partitions: number
  replicas?: number
}

/** The admin surface the integration depends on (a narrow view of the platformatic `Admin`). */
export interface AdminClient {
  /** Creates topics, ignoring any that already exist; any other failure rejects. */
  createTopics(topics: TopicSpec[]): Promise<void>
  /** Returns the partition count of each named topic that exists; a failure to read one rejects. */
  partitionCounts?(topics: string[]): Promise<Map<string, number>>
  close(): Promise<void>
}

/** Creates the `@platformatic/kafka` clients of an instance, or a test's fakes. */
export interface KafkaClients {
  createProducer(config: ResolvedKafkaConfig): LibraryProducer
  /**
   * `config.consumer` holds the settings of this one consumer, and `instance` names the Kafka instance it belongs to.
   */
  createConsumer(config: ResolvedKafkaConfig, groupID: string, instance: string): ConsumerClient
  /** Creates an admin client for topic provisioning; a fake may omit it. */
  createAdmin?(config: ResolvedKafkaConfig): AdminClient
}

export const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0

/** Internal: the options that are set, so that what lies under an `undefined` one applies. */
export function withoutUnset<T extends object>(options: T): T {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as T
}

const MAX_BUFFERED = 1024
const INT16 = 32_767
const INT32 = 2_147_483_647
const POSITIVE_TIMER = 'is not a positive duration of at most 2147483647ms'
const TIMER = 'is not a duration from 0ms to 2147483647ms'
export const ACKS: Record<KafkaProducerAcks, number> = {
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

function checkCount(option: string, value: number | undefined, min: 0 | 1, solution: string): void {
  if (value !== undefined && !isIntegerIn(value, min, Number.MAX_SAFE_INTEGER)) {
    throw new ErrKafkaInvalidOption(option, value, `is not an integer of at least ${min}`, solution)
  }
}

// An age is compared with a clock, not waited on: it has no upper bound.
function checkAge(option: string, value: Duration | undefined, solution: string): void {
  if (value !== undefined && !inRange(value, 0, Number.POSITIVE_INFINITY)) {
    throw new ErrKafkaInvalidDuration(option, value, 'is not a finite duration of at least 0ms', solution)
  }
}

// The library refuses the same two, but only once a consumer joined its group.
function checkFallback(mode: KafkaFallbackMode, duration: Duration | undefined): void {
  if (mode === 'duration' && duration === undefined) {
    throw new ErrKafkaInvalidOption(
      'fallbackMode',
      '"duration"',
      'needs a fallbackDuration',
      'Give the duration with the mode, such as k.fallbackMode("duration", 7 * Day)',
      'Or set "fallbackDuration" in the configuration block handed to k.config(...)',
    )
  }
  if (mode !== 'duration' && duration !== undefined) {
    throw new ErrKafkaInvalidOption(
      'fallbackDuration',
      `${duration}ms`,
      `does not apply to fallbackMode "${mode}"`,
      'Remove fallbackDuration from the configuration block',
      'Or set fallbackMode to "duration"',
    )
  }
  checkAge('fallbackDuration', duration, 'Set fallbackDuration to a duration such as 7 * Day')
}

// In strict mode the library refuses this when it creates a client, which for the producer is at the first send. It
// sees whole milliseconds, rounded up.
function checkStrictKeepAlive(option: string, value: Duration | undefined): void {
  if (value !== undefined && value > 0 && Math.ceil(value) < Second) {
    throw new ErrKafkaInvalidDuration(
      option,
      value,
      'is under 1 second, which client.strict refuses',
      `Set ${option} to at least 1 * Second, or to 0 for the system default`,
      'Or remove client.strict',
    )
  }
}

const LIBRARY_ID = new RegExp(idProperty.pattern)

/**
 * Checks a client or group id against the rule the library applies in strict mode.
 *
 * @throws ErrKafkaInvalidOption when `client.strict` is on and the id is empty or holds whitespace.
 */
export function checkID(option: string, value: string, client: KafkaClientOptions, solution: string): void {
  if (client.strict && !LIBRARY_ID.test(value)) {
    throw new ErrKafkaInvalidOption(
      option,
      JSON.stringify(value),
      'is empty or holds whitespace, which client.strict refuses',
      solution,
      'Or remove client.strict',
    )
  }
}

/**
 * Checks a partition count a topic is created with.
 *
 * @throws ErrKafkaInvalidOption when it is not an integer from 1 to 2147483647.
 */
export function checkPartitions(option: string, value: number | undefined, solution: string): void {
  if (value !== undefined && !isIntegerIn(value, 1, INT32)) {
    throw new ErrKafkaInvalidOption(option, value, 'is not an integer from 1 to 2147483647', solution)
  }
}

/** Internal: the `rebalanceTimeout` a consumer is created with; `undefined` leaves the library's default. */
export function rebalanceTimeoutOf(consumer: KafkaConsumerConfig): Duration | undefined {
  if (consumer.rebalanceTimeout !== undefined || consumer.waitForPendingCommitsOnRebalance !== true) {
    return consumer.rebalanceTimeout
  }
  // The library sends no heartbeat while a rebalance waits for commits, so the wait is kept within the session.
  return consumer.sessionTimeout ?? defaultConsumerOptions.sessionTimeout
}

// The library checks the group timeouts against each other in the consumer constructor, on whole milliseconds, with
// its own defaults for what is unset: the same check here fails start-up with an Err class instead.
function checkGroupTimeouts(consumer: KafkaConsumerConfig, at: string): void {
  const session = Math.ceil(consumer.sessionTimeout ?? defaultConsumerOptions.sessionTimeout)
  const rebalance = Math.ceil(rebalanceTimeoutOf(consumer) ?? defaultConsumerOptions.rebalanceTimeout)
  const heartbeat = Math.ceil(consumer.heartbeatInterval ?? defaultConsumerOptions.heartbeatInterval)
  if (rebalance < session) {
    throw new ErrKafkaInvalidDuration(
      `${at}.rebalanceTimeout`,
      rebalance,
      `is shorter than ${at}.sessionTimeout (${session}ms)`,
      `Set ${at}.rebalanceTimeout to at least ${at}.sessionTimeout`,
    )
  }
  // Below the session timeout is below the rebalance timeout too, which is at least the session timeout.
  if (heartbeat >= session) {
    throw new ErrKafkaInvalidDuration(
      `${at}.heartbeatInterval`,
      heartbeat,
      `is not shorter than ${at}.sessionTimeout (${session}ms)`,
      `Set ${at}.heartbeatInterval below ${at}.sessionTimeout, such as a third of it`,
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
  checkCount(
    'producer.maxBufferedMessages',
    producer.maxBufferedMessages,
    1,
    'Set producer.maxBufferedMessages to an integer such as 10000',
  )
  const { maxBufferedSize } = producer
  if (maxBufferedSize !== undefined && !isPositiveInteger(maxBufferedSize)) {
    throw new ErrKafkaInvalidSize(
      'producer.maxBufferedSize',
      maxBufferedSize,
      'is not a size of at least 1 byte',
      'Set producer.maxBufferedSize to a size such as 64 * MiB',
    )
  }

  return {
    acks: ACKS[acks],
    idempotent,
    compression: producer.compression ?? 'none',
    linger: producer.linger,
    maxBatchSize: producer.maxBatchSize,
    retries,
    retryDelay: producer.retryDelay,
    sendTimeout: producer.sendTimeout,
    autocreateTopics: producer.autocreateTopics,
    repeatOnStaleMetadata: producer.repeatOnStaleMetadata,
    maxBufferedMessages: producer.maxBufferedMessages,
    maxBufferedSize,
    orderedSends: producer.orderedSends,
  }
}

function resolveConsumer(consumer: KafkaConsumerOptions = {}, at = 'consumer'): KafkaConsumerOptions {
  const timeouts = [
    [`${at}.sessionTimeout`, consumer.sessionTimeout, 'such as 45 * Second'],
    [`${at}.rebalanceTimeout`, consumer.rebalanceTimeout, 'such as 60 * Second'],
    [`${at}.heartbeatInterval`, consumer.heartbeatInterval, 'such as 3 * Second'],
  ] as const
  for (const [option, value, example] of timeouts) {
    checkDuration(option, value, 'positive', `Set ${option} to a positive duration, ${example}`)
  }

  // 0 asks for an immediate answer.
  checkDuration(
    `${at}.fetchMaxWait`,
    consumer.fetchMaxWait,
    0,
    `Set ${at}.fetchMaxWait to a duration such as 500 * Millisecond`,
  )
  checkDuration(
    `${at}.fetchErrorBackoff`,
    consumer.fetchErrorBackoff,
    0,
    `Set ${at}.fetchErrorBackoff to a duration such as 500 * Millisecond`,
  )
  checkDuration(
    `${at}.heartbeatStallTimeout`,
    consumer.heartbeatStallTimeout,
    0,
    `Set ${at}.heartbeatStallTimeout to a duration such as 30 * Second`,
  )
  checkDuration(
    `${at}.leaveGroupTimeout`,
    consumer.leaveGroupTimeout,
    0,
    `Set ${at}.leaveGroupTimeout to a duration such as 5 * Second`,
  )
  checkDuration(
    `${at}.commitLinger`,
    consumer.commitLinger,
    0,
    `Set ${at}.commitLinger to a duration such as 100 * Millisecond`,
  )
  checkDuration(
    `${at}.groupLostRejoinDelay`,
    consumer.groupLostRejoinDelay,
    0,
    `Set ${at}.groupLostRejoinDelay to a duration such as 5 * Second`,
  )
  checkGroupTimeouts(consumer, at)

  checkSize(`${at}.fetchMinSize`, consumer.fetchMinSize, 0, `Set ${at}.fetchMinSize to a size such as 1 * KiB`)
  checkSize(`${at}.fetchMaxSize`, consumer.fetchMaxSize, 1, `Set ${at}.fetchMaxSize to a size such as 50 * MiB`)
  checkSize(
    `${at}.fetchMaxPartitionSize`,
    consumer.fetchMaxPartitionSize,
    1,
    `Set ${at}.fetchMaxPartitionSize to a size such as 1 * MiB`,
  )
  checkCount(`${at}.highWaterMark`, consumer.highWaterMark, 1, `Set ${at}.highWaterMark to an integer such as 1024`)

  return { ...consumer }
}

/**
 * A listener's consumer settings: the instance's, with the listener's own over them.
 *
 * @param listener - The listener's method name, which an error names.
 * @throws ErrKafkaInvalidDuration when a duration is out of its range, or the timeouts are out of order.
 * @throws ErrKafkaInvalidSize when a size is out of its range.
 * @throws ErrKafkaInvalidOption when a count is out of its range.
 */
export function resolveListenerConsumer(
  instance: KafkaConsumerOptions,
  own: KafkaConsumerOptions,
  listener: string,
): KafkaConsumerOptions {
  return resolveConsumer({ ...instance, ...withoutUnset(own) }, `@KafkaListener "${listener}" consumer`)
}

function resolveClient(client: KafkaClientOptions = {}): KafkaClientOptions {
  const positive = [
    ['client.timeout', client.timeout],
    ['client.connectTimeout', client.connectTimeout],
    ['client.requestTimeout', client.requestTimeout],
  ] as const
  for (const [option, value] of positive) {
    checkDuration(option, value, 'positive', `Set ${option} to a positive duration, such as 5 * Second`)
  }

  const durations = [
    ['client.connectionsMaxIdle', client.connectionsMaxIdle],
    ['client.keepAlive.initialDelay', client.keepAlive?.initialDelay],
    ['client.keepAlive.interval', client.keepAlive?.interval],
  ] as const
  for (const [option, value] of durations) {
    checkDuration(option, value, 0, `Set ${option} to a duration such as 30 * Second`)
  }
  if (client.strict) {
    checkStrictKeepAlive('client.keepAlive.initialDelay', client.keepAlive?.initialDelay)
    checkStrictKeepAlive('client.keepAlive.interval', client.keepAlive?.interval)
  }

  const ages = [
    ['client.metadataMaxAge', client.metadataMaxAge],
    ['client.knownBrokersMaxAge', client.knownBrokersMaxAge],
  ] as const
  for (const [option, value] of ages) {
    checkAge(option, value, `Set ${option} to a duration such as 5 * Minute`)
  }

  const counts = [
    ['client.maxInflights', client.maxInflights],
    ['client.maxRetryErrors', client.maxRetryErrors],
    ['client.keepAlive.count', client.keepAlive?.count],
  ] as const
  for (const [option, value] of counts) {
    checkCount(option, value, 1, `Set ${option} to an integer such as 5`)
  }
  checkDuration('client.retryDelay', client.retryDelay, 0, 'Set client.retryDelay to a duration such as 1 * Second')
  if (typeof client.retries !== 'boolean') {
    checkCount('client.retries', client.retries, 0, 'Set client.retries to an integer such as 3')
  }
  checkCount(
    'client.maxAbsentKnownBrokers',
    client.maxAbsentKnownBrokers,
    0,
    'Set client.maxAbsentKnownBrokers to an integer such as 10',
  )

  checkSize(
    'client.maxResponseSize',
    client.maxResponseSize,
    1,
    'Set client.maxResponseSize to a size such as 100 * MiB',
  )

  return { ...client }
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

function resolveRegistry(config: KafkaSettings, keySerializer: KafkaSerializers['key']): RegistrySerde | undefined {
  if (config.schemaRegistry === undefined) {
    return undefined
  }
  if (config.serializers?.value !== undefined) {
    throw new ErrKafkaSchemaRegistryConflict('serializers', 'value')
  }
  if (config.deserializers?.value !== undefined) {
    throw new ErrKafkaSchemaRegistryConflict('deserializers', 'value')
  }
  const keys = config.schemaRegistryKeys === true
  if (keys && config.deserializers?.key !== undefined) {
    throw new ErrKafkaSchemaRegistryConflict('deserializers', 'key')
  }
  return registrySerde(config.schemaRegistry, keySerializer!, keys)
}

/**
 * Checks an instance's settings and fills in the defaults.
 *
 * @throws ErrKafkaInvalidDuration when a duration is out of its range, or the consumer's timeouts are out of order.
 * @throws ErrKafkaInvalidSize when a size is out of its range.
 * @throws ErrKafkaInvalidOption when a count or `sasl.reauthFraction` is out of its range, or `fallbackMode` and
 *   `fallbackDuration` do not go together.
 * @throws ErrKafkaIdempotentAcks when the producer is idempotent and `acks` is not `all`.
 * @throws ErrKafkaInvalidTLS when a TLS value and its file are both set, or a file cannot be read.
 * @throws ErrKafkaSchemaRegistryConflict when a schema registry and a serializer or deserializer of the instance set
 *   the same part.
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
  const client = resolveClient(config.client)
  const clientId = config.clientId ?? 'caffeine-kafka'
  checkID('clientId', clientId, client, 'Set the client id without whitespace, such as k.clientID("order-service")')
  const topicProvisioning = resolveTopicProvisioning(config.topicProvisioning)
  checkDuration(
    'sasl.reauthLeadTime',
    config.sasl?.reauthLeadTime,
    0,
    'Set sasl.reauthLeadTime to a duration such as 30 * Second',
  )
  const reauthFraction = config.sasl?.reauthFraction
  if (reauthFraction !== undefined && !(Number.isFinite(reauthFraction) && reauthFraction > 0 && reauthFraction <= 1)) {
    throw new ErrKafkaInvalidOption(
      'sasl.reauthFraction',
      reauthFraction,
      'is not a number above 0 and at most 1',
      'Set sasl.reauthFraction to a number such as 0.8',
    )
  }
  const connection = resolveConnection({
    sasl: config.sasl,
    tls: config.tls,
    tlsServerName: config.tlsServerName,
  })
  // One given as `undefined` is unset too. Without the default, the library would write any key as it comes.
  const keySerializer = config.serializers?.key ?? defaults.serializers.key
  const registry = resolveRegistry(config, keySerializer)
  const fallbackMode = config.fallbackMode ?? 'earliest'
  checkFallback(fallbackMode, config.fallbackDuration)

  return {
    brokers,
    clientId,
    connection,
    producer,
    consumer,
    client,
    groupId: config.groupId,
    serializers: {
      ...defaults.serializers,
      ...config.serializers,
      ...(registry === undefined
        ? { key: keySerializer }
        : { key: registry.keySerializer, value: registry.serializer }),
    },
    deserializers: {
      ...defaults.deserializers,
      ...config.deserializers,
      ...(registry === undefined ? {} : withoutUnset({ key: registry.keyDeserializer, value: registry.deserializer })),
    },
    headerMapper: config.headerMapper,
    registry,
    ackMode: config.ackMode ?? 'record',
    fallbackMode,
    fallbackDuration: config.fallbackDuration,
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
