import type { Ctor } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'
import type { Deserializers, Message, MessageToProduce, Serializers } from '@platformatic/kafka'

import { ErrKafkaInvalidDrainTimeout, ErrKafkaInvalidOption } from './errors.js'
import type { DeadLetterOptions, ErrorClassifier, KafkaRecoverer, RetryPolicy } from './retry/error_handling.js'
import type { RetryStrategy } from './retry/retry.js'

/** A consumed record handed to a `@KafkaListener` method. Alias of the platformatic `Message`. */
export type KafkaMessage<Value = unknown> = Message<string, Value, string, string>

/**
 * Commit strategy. `record` (default) commits each record once every listener on it has succeeded or been recovered.
 * `manual` commits when the handler calls `ctx.ack()`. `auto` hands offsets to `@platformatic/kafka` autocommit (see
 * `@KafkaListener` `autocommit`), which commits fetched records before they are handled.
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

/** The raw record handed to a deserialization-error handler (the value never deserialized). */
export interface DeserializationErrorRecord {
  topic: string
  partition: number
  offset: bigint
  rawValue?: Buffer
  headers?: Map<string, string>
}

/** Handles a record whose key/value could not be deserialized. Runs instead of the listener. */
export type DeserializationErrorHandler = (error: unknown, record: DeserializationErrorRecord) => void | Promise<void>

/** Controls auto-creation of the retry/dead-letter topics a non-blocking retry strategy declares. */
export interface TopicProvisioning {
  /** Create declared retry/DLT topics via the `Admin` client at startup. Default `true`. */
  autoCreate?: boolean
  /** Partition count for auto-created topics (a strategy's per-topic value wins). Default `1`. */
  partitions?: number
  /** Replication factor for auto-created topics. Default `1`. */
  replicas?: number
}

/** A record accepted by the producer/template. */
export type KafkaOutboundMessage<Value = unknown> = MessageToProduce<string, Value, string, string>

/** Serializers used by the producer. String key, arbitrary value (JSON by default). */
export type KafkaSerializers = Partial<Serializers<string, unknown, string, string>>

/** Deserializers used by consumers. String key, arbitrary value (JSON by default). */
export type KafkaDeserializers = Partial<Deserializers<string, unknown, string, string>>

/**
 * User-facing Kafka configuration, supplied through the plugin (`Kafka({ ... })`) or, later, application
 * config. `brokers` is the only required field.
 */
export interface KafkaConfig {
  /** One or more `host:port` bootstrap brokers. */
  brokers: string | readonly string[]
  /** Client identifier reported to the broker. Defaults to `caffeine-kafka`. */
  clientId?: string
  /** Default consumer group id, used by listeners that do not declare their own. */
  groupId?: string
  /** Overrides the default producer serializers (`{ key: string, value: json }`). */
  serializers?: KafkaSerializers
  /** Overrides the default consumer deserializers (`{ key: string, value: json }`). */
  deserializers?: KafkaDeserializers
  /** Commit strategy; defaults to `record`. */
  ackMode?: KafkaAckMode
  /** Where a consumer group with no committed offset starts reading; defaults to `earliest`. */
  fallbackMode?: KafkaFallbackMode
  /**
   * How long `stop()` waits for in-flight records and their commits before closing the consumers. After it, the
   * container issues nothing more of its own: records still running stay uncommitted and are redelivered. Closing can
   * still wait for a commit already in flight. Under `ackMode: 'auto'`, the library may already have committed records
   * still running. Keep it inside the application's `shutdownTimeout`. Default 20 seconds.
   */
  drainTimeout?: Duration
  /** Instance-default retry policy for failing handlers (blocking retry). Overridable per listener. */
  retry?: RetryPolicy
  /** Instance-default retry strategy; overrides `retry`. Use `retryTopics` for non-blocking. */
  retryStrategy?: RetryStrategy
  /** Auto-creation of the retry/dead-letter topics a non-blocking strategy declares. */
  topicProvisioning?: TopicProvisioning
  /** Enables dead-letter recovery (default `${topic}-${groupId}.DLT`). `true` uses defaults; an object customizes it. */
  deadLetter?: DeadLetterOptions | boolean
  /** Exceptions that must never be retried (go straight to the recoverer). */
  notRetryable?: Ctor<Error>[]
  /** If set, only these exceptions are retried (everything else recovers immediately). */
  retryable?: Ctor<Error>[]
  /** Full control over retry classification; wins over `notRetryable`/`retryable`. */
  classifier?: ErrorClassifier
  /**
   * Terminal recoverer invoked after retries are exhausted. Overrides the built-in dead-letter recoverer.
   *
   * Under the `record` and `manual` ack modes, when it rejects, until `maxRecoveryFailures` is reached, the record
   * stays uncommitted, the consume loop fails, and the reopened consumer reads again from the group's committed offset,
   * or by `fallbackMode` when the group has none (`latest` then skips the record). Under `auto` the library may already
   * have committed the record, so it may not be redelivered.
   */
  recoverer?: KafkaRecoverer
  /**
   * Handles records that fail deserialization (routed here instead of the listener).
   *
   * Under the `record` and `manual` ack modes, when it rejects, until `maxRecoveryFailures` is reached, the record
   * stays uncommitted, the consume loop fails, and the reopened consumer reads again from the group's committed offset,
   * or by `fallbackMode` when the group has none (`latest` then skips the record). Under `auto` the library may already
   * have committed the record, so it may not be redelivered.
   */
  onDeserializationError?: DeserializationErrorHandler
  /**
   * How many failed deliveries of one record recovery may have before the engine treats the record as recovered and
   * commits it. Unset: under `record` and `manual` ack modes, a record whose recovery fails stays uncommitted until
   * recovery succeeds, and is read again as {@link KafkaConfig.recoverer} describes.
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
  /**
   * Observation hook invoked when the pipeline finally gives up on a message (after retries, before/around
   * recovery). Fire-and-forget — logging/metrics only; retry/skip/dead-letter decisions come from the config
   * above.
   */
  onError?: (error: unknown, message: KafkaMessage) => void
}

/** Normalized configuration the runtime works with — brokers as an array, defaults filled in. */
export interface ResolvedKafkaConfig {
  brokers: string[]
  clientId: string
  groupId?: string
  serializers: KafkaSerializers
  deserializers: KafkaDeserializers
  ackMode: KafkaAckMode
  fallbackMode: KafkaFallbackMode
  drainTimeout: Duration
  retry?: RetryPolicy
  retryStrategy?: RetryStrategy
  // `partitions` stays optional: unset means "inherit the source topic's partition count" at provisioning time.
  topicProvisioning: { autoCreate: boolean; partitions?: number; replicas: number }
  deadLetter?: DeadLetterOptions | boolean
  notRetryable?: Ctor<Error>[]
  retryable?: Ctor<Error>[]
  classifier?: ErrorClassifier
  recoverer?: KafkaRecoverer
  onDeserializationError?: DeserializationErrorHandler
  maxRecoveryFailures?: number
  concurrency: number
  maxBuffered: number
  onError?: (error: unknown, message: KafkaMessage) => void
}

/** The producer surface the integration depends on (a narrow view of the platformatic `Producer`). */
export interface ProducerClient {
  send(options: { messages: KafkaOutboundMessage[]; acks?: number }): Promise<unknown>
  close(force?: boolean): Promise<void>
}

/** A consumed-message stream: async-iterable with an explicit `close` (matches platformatic `MessagesStream`). */
export interface ConsumerStream extends AsyncIterable<KafkaMessage> {
  close(): Promise<void>
  /** Stops fetching further records; the container calls it when it starts to stop. Optional — fakes may omit it. */
  pause?(): void
}

/** The consumer surface the integration depends on (a narrow view of the platformatic `Consumer`). */
export interface ConsumerClient {
  consume(options: {
    topics: string[]
    autocommit?: boolean | number
    deserializers?: KafkaDeserializers
    fallbackMode: KafkaFallbackMode
  }): Promise<ConsumerStream>
  close(force?: boolean): Promise<void>
  /** Subscribes to a normalized lifecycle event. Optional — fakes may omit it. */
  on?(event: KafkaConsumerEvent, listener: (payload: KafkaConsumerEventPayload) => void): void
}

/** Normalized consumer lifecycle events surfaced by {@link KafkaListenerContainer}. */
export type KafkaConsumerEvent = 'join' | 'leave' | 'rebalance' | 'connect' | 'disconnect' | 'lag'

/** Payload carried by a normalized consumer lifecycle event. */
export interface KafkaConsumerEventPayload {
  groupId: string
  [key: string]: unknown
}

/** A topic to create, for {@link AdminClient.createTopics}. */
export interface TopicSpec {
  topic: string
  partitions: number
  replicas: number
}

/** The admin surface the integration depends on (a narrow view of the platformatic `Admin`). */
export interface AdminClient {
  /** Creates topics, ignoring any that already exist. */
  createTopics(topics: TopicSpec[]): Promise<void>
  /** Returns the partition count of each named topic that exists (absent when the topic is unknown). Optional. */
  partitionCounts?(topics: string[]): Promise<Map<string, number>>
  close(): Promise<void>
}

/**
 * The client factory seam. The default implementation builds real platformatic clients; tests pass a fake
 * to drive the integration without a broker.
 */
export interface KafkaClients {
  createProducer(config: ResolvedKafkaConfig): ProducerClient
  createConsumer(config: ResolvedKafkaConfig, groupId: string): ConsumerClient
  /** Creates an admin client for topic provisioning. Optional — fakes/minimal setups may omit it. */
  createAdmin?(config: ResolvedKafkaConfig): AdminClient
}

export const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0

// The largest delay `setTimeout` honours; above it, the timer fires after 1 ms instead.
const MAX_TIMER_DELAY: Duration = 2_147_483_647

const MAX_BUFFERED = 1024

/**
 * Normalizes user config: brokers to an array, a default client id, and default (string/JSON) serializers.
 *
 * @throws ErrKafkaInvalidDrainTimeout when `drainTimeout` is not a positive duration a timer can wait.
 * @throws ErrKafkaInvalidOption when `maxRecoveryFailures`, `concurrency` or `maxBuffered` is not a positive integer.
 */
export function resolveConfig(
  config: KafkaConfig,
  defaults: {
    serializers: KafkaSerializers
    deserializers: KafkaDeserializers
  },
): ResolvedKafkaConfig {
  const brokers = typeof config.brokers === 'string' ? [config.brokers] : [...config.brokers]

  const drainTimeout = config.drainTimeout ?? 20 * Second
  if (!(drainTimeout > 0 && drainTimeout <= MAX_TIMER_DELAY)) {
    throw new ErrKafkaInvalidDrainTimeout(drainTimeout)
  }

  const { maxRecoveryFailures } = config
  if (maxRecoveryFailures !== undefined && !isPositiveInteger(maxRecoveryFailures)) {
    throw new ErrKafkaInvalidOption(
      'maxRecoveryFailures',
      maxRecoveryFailures,
      'Set maxRecoveryFailures to a positive integer, such as k.maxRecoveryFailures(5)',
    )
  }

  const concurrency = config.concurrency ?? 1
  if (!isPositiveInteger(concurrency)) {
    throw new ErrKafkaInvalidOption(
      'concurrency',
      concurrency,
      'Set concurrency to a positive integer, such as k.concurrency(4)',
    )
  }

  const maxBuffered = config.maxBuffered ?? MAX_BUFFERED
  if (!isPositiveInteger(maxBuffered)) {
    throw new ErrKafkaInvalidOption(
      'maxBuffered',
      maxBuffered,
      'Set maxBuffered to a positive integer, such as k.maxBuffered(2048)',
    )
  }

  return {
    brokers,
    clientId: config.clientId ?? 'caffeine-kafka',
    groupId: config.groupId,
    serializers: { ...defaults.serializers, ...config.serializers },
    deserializers: { ...defaults.deserializers, ...config.deserializers },
    ackMode: config.ackMode ?? 'record',
    fallbackMode: config.fallbackMode ?? 'earliest',
    drainTimeout,
    retry: config.retry,
    retryStrategy: config.retryStrategy,
    topicProvisioning: {
      autoCreate: config.topicProvisioning?.autoCreate ?? true,
      // Left undefined when the user did not set it, so provisioning inherits the source topic's partition count.
      partitions: config.topicProvisioning?.partitions,
      replicas: config.topicProvisioning?.replicas ?? 1,
    },
    deadLetter: config.deadLetter,
    notRetryable: config.notRetryable,
    retryable: config.retryable,
    classifier: config.classifier,
    recoverer: config.recoverer,
    onDeserializationError: config.onDeserializationError,
    maxRecoveryFailures,
    concurrency,
    maxBuffered,
    onError: config.onError,
  }
}
