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
 * positions itself again. `duration` starts at the first record whose timestamp is not older than `fallbackDuration`,
 * or at the end when there is none. The age is measured when the partition is positioned: one positioned again before
 * a commit, as when a failed consumer reopens, may start past records that grew too old. `fail` fails the consumer, and
 * fails it again on every restart, until an offset is committed.
 */
export type KafkaFallbackMode = 'earliest' | 'latest' | 'duration' | 'fail'

/**
 * Controls auto-creation of the retry/dead-letter topics a non-blocking retry strategy declares. Blocking retry
 * declares none: its dead-letter topic is not created at start-up. A dead-letter topic is created there only when
 * `deadLetter` publishes to the one the strategy names.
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

/** A record accepted by the `KafkaProducer`. */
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
  /**
   * Lets the broker create a topic a send names and that does not exist, when the broker allows it
   * (`auto.create.topics.enable`), with the broker's own partition and replica defaults. Applies to every send of the
   * instance, retry and dead-letter forwards included, unless a send's own setting says otherwise. Default `false`:
   * such a send rejects.
   */
  autocreateTopics?: boolean
  /** Sends a record again after refreshing the metadata when its partition moved to another broker. Default `true`. */
  repeatOnStaleMetadata?: boolean
  /**
   * The most records a producer holds that are not written yet. A send that would pass it rejects. Unset: no limit. The
   * records a consumer forwards to a retry or dead-letter topic go through a producer of their own with the same limit:
   * one it refuses counts as a failed recovery.
   */
  maxBufferedMessages?: number
  /**
   * The same limit as {@link maxBufferedMessages}, on the size of the records: keys, values and headers. Keep it well
   * above the largest record the instance consumes: a forward adds headers to it, and one over the limit is always
   * refused. Unset: no limit.
   */
  maxBufferedSize?: ByteSize
  /**
   * Keeps the records of a partition in the order they were sent with `idempotent: false`. Default `false`. An
   * idempotent producer always keeps it.
   */
  orderedSends?: boolean
}

/**
 * Consumer settings: of every consumer of the instance, or, on a `@KafkaListener`, of that listener's own, over the
 * instance's. One left unset on a listener keeps the instance's; one left unset on the instance keeps
 * `@platformatic/kafka`'s default.
 */
export interface KafkaConsumerConfig {
  /** How long the group waits for a heartbeat before it drops the consumer. Default 60 seconds. */
  sessionTimeout?: Duration
  /**
   * How long the group waits for every member to rejoin during a rebalance. With the `consumer` protocol, how long a
   * consumer has to give up the partitions it lost. Default 102 seconds, or `sessionTimeout` with
   * `waitForPendingCommitsOnRebalance`.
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
  /** Checks the checksum of every batch read. A batch that fails it fails the consumer. Default `false`. */
  checkCrcs?: boolean
  /**
   * Lets the broker create a topic a listener reads and that does not exist, when the broker allows it
   * (`auto.create.topics.enable`). Default `false`.
   */
  autocreateTopics?: boolean
  /** How long a consumer waits before it fetches again from a partition whose fetch failed. Default 500 milliseconds. */
  fetchErrorBackoff?: Duration
  /**
   * Keeps a consumer reading when a fetch ran out of retries on an error that can be retried: it fetches again after
   * `fetchErrorBackoff`, where it would fail and reopen. An error that cannot be retried still fails it. The
   * container's status does not change while it recovers: `fetchError` reports each such failure. Default `false`.
   */
  recoverFetchErrors?: boolean
  /**
   * `read_committed` (default) hands a listener the records of committed transactions and those written outside one.
   * `read_uncommitted` also hands it those of open and aborted transactions.
   */
  isolationLevel?: 'read_committed' | 'read_uncommitted'
  /** Records the library's stream holds read and not yet taken, ahead of `maxBuffered`. Default 1024. */
  highWaterMark?: number
  /**
   * How long a commit waits for others, so that one request sends them together. Default 0: a commit is sent once no
   * other is in flight. Those waiting are sent at once when a rebalance starts and when the consumer closes. A stop,
   * and a failed consumer before it reopens, waits for them first, up to `drainTimeout`. While 1024 commits of a
   * consumer wait, it starts no record: a long wait slows a fast listener.
   *
   * Unused with autocommit. Under `ackMode: 'auto'` it applies to a listener that sets `autocommit: false`, where an
   * awaited `ctx.ack()` resolves once the request that carries its commit is answered.
   */
  commitLinger?: Duration
  /**
   * Reads a partition the consumer keeps through a rebalance on from its position. Default `false`: a partition with a
   * committed offset goes back to it, and the records read and not committed yet are fetched again. The listener is
   * not called again for them either way. With it, a consumer its group dropped and took back may handle again what
   * another consumer handled meanwhile.
   */
  keepPositionsOnRebalance?: boolean
  /**
   * Has a rebalance wait until the records already read are committed, so that the next owner of a partition does not
   * handle them again. Default `false`. The consumers of retry topics never wait, and neither does one with autocommit.
   *
   * Left unset, `rebalanceTimeout` is then `sessionTimeout`.
   *
   * With the `classic` protocol, a consumer waits for at most `rebalanceTimeout` less two `heartbeatInterval`s, and the
   * rest of the group waits for it, an application that is starting included. With `rebalanceTimeout` well above
   * `sessionTimeout`, a listener call longer than `sessionTimeout` has the group drop the consumer, and its record is
   * handled again. With `cooperative-sticky` it waits for the partitions it gives up only, for up to
   * `rebalanceTimeout`.
   *
   * With the `consumer` protocol it waits for the partitions it gives up only, for up to `rebalanceTimeout`. A wait that
   * runs out has the broker remove the consumer, which is then closed and reopened.
   *
   * A record not committed in time makes every rebalance wait that long: one a `manual` listener never acks, with none
   * acked after it, one in a long retry backoff, one of a paused group. A smaller `highWaterMark` and `maxBuffered`
   * leave fewer records to wait for. A `commitLinger` adds to the wait, and a commit it still holds when the wait ends
   * may not be sent.
   */
  waitForPendingCommitsOnRebalance?: boolean
  /**
   * How long a consumer's heartbeats may go unanswered before it reports `consumer:heartbeat:stalled`. Default: the
   * rebalance timeout. At 0 a heartbeat that is not answered at once counts as a stall. One stall is reported once,
   * until a heartbeat is answered.
   */
  heartbeatStallTimeout?: Duration
  /**
   * How long closing a consumer waits for its request to leave the group. Unset: as long as the request takes. At 0 it
   * sends none, and the group keeps the member until its session expires. With the `classic` protocol, no effect with
   * `groupInstanceId`.
   */
  leaveGroupTimeout?: Duration
  /**
   * Who assigns the partitions of the group. `classic` (default): its members do, with `protocols`. `consumer`: the
   * broker does (KIP-848, Kafka 4.0 or later), and a rebalance stops only the partitions that change owner.
   *
   * With `consumer` the broker sets the session timeout and the heartbeat interval
   * (`group.consumer.session.timeout.ms`, `group.consumer.heartbeat.interval.ms`). `sessionTimeout` and
   * `heartbeatInterval` do not reach it, though start-up still checks them against each other and `rebalanceTimeout`.
   * Unused too are `protocols`, `groupLostRejoinDelay`, `partitionAssigner`, `partitionAssignerTopicsSelector`,
   * `protocolsMetadata` and `assignmentUserData`. A consumer the broker removed from the group is closed and reopened
   * after a backoff.
   *
   * With `consumer` and a `groupInstanceId`, a process that died without leaving the group keeps its id until its
   * session expires: until then, start-up under the same id fails.
   */
  groupProtocol?: GroupProtocolValue
  /**
   * The broker's assignor for the group with `groupProtocol: 'consumer'`, such as `uniform` or `range`. Unset: the
   * broker's default. One the broker does not have fails start-up. Unused with `classic`.
   */
  groupRemoteAssignor?: string
  /**
   * Makes the consumer a static member of its group. One that comes back before its session expires, with the group
   * stable and its assignor unchanged, gets its partitions back without a rebalance.
   *
   * The id must differ between the running processes of a group and stay the same when one restarts, such as the name
   * of a StatefulSet pod. Two processes with one id take the membership from each other with the `classic` protocol;
   * with `consumer`, the second one fails to start. Listeners that share a group each set their own on
   * `@KafkaListener`, or start fails with `ErrKafkaInvalidOption`. Two named instances that share a group on one
   * cluster need different ids too, which is not checked. The consumers of retry topics use the listener's id, in their
   * own groups.
   *
   * A stopped consumer keeps its partitions until its session expires, and nobody reads them meanwhile. Give a listener
   * whose topics change a new id: under the old one it keeps its old partitions, and may read nothing until the group
   * rebalances.
   */
  groupInstanceId?: string
  /**
   * The assignors the consumer offers, in order of preference. Default `roundrobin`.
   * `{ name: 'cooperative-sticky', version: 3 }` moves only the partitions that change owner. The members of a group
   * must share one, or the broker refuses the join.
   */
  protocols?: readonly GroupProtocolSubscription[]
  /**
   * Unset or 0, a consumer that lost its membership is closed and reopened after a backoff. Above 0, it stays open and
   * joins again after this wait, and after each try that fails. Unused with the `consumer` protocol, which always
   * reopens.
   *
   * Until it has joined, the status is `failed`, and only the loss is reported, not the tries that fail. Its listener
   * may be handed records another consumer now owns. Its commits wait or are dropped, so records may be handled again,
   * and a stop waits for them up to `drainTimeout`. If its stream fails meanwhile, it is closed and reopened all the
   * same.
   */
  groupLostRejoinDelay?: Duration
}

/**
 * What `k.consumer(...)` and the `consumer` of `@KafkaListener` take: {@link KafkaConsumerConfig}, and what only code
 * can give.
 */
export interface KafkaConsumerOptions extends KafkaConsumerConfig {
  /**
   * Assigns the partitions to the members, on the group's leader, in place of the built-in assignor of whichever
   * protocol the group picked. Under `cooperative-sticky` it must not give a member a partition another one still owns,
   * or both read it. When it throws, start-up fails with that error, or the consumer fails and reopens after a backoff.
   * The members of the group hold no partition until it closed.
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

/**
 * Settings of every client of the instance: the producer, each consumer and the admin client. Each one left unset keeps
 * `@platformatic/kafka`'s default.
 */
export interface KafkaClientConfig {
  /**
   * How long a broker may take to complete a send or an admin request, such as waiting for its replicas. Keep it below
   * `requestTimeout`. Default 5 seconds.
   */
  timeout?: Duration
  /** How long a connection to a broker may take, its TLS and SASL handshakes included. Default 5 seconds. */
  connectTimeout?: Duration
  /**
   * How long a client waits for a broker's answer. A fetch and a group join get the time the broker may hold them on
   * top. Default 30 seconds.
   */
  requestTimeout?: Duration
  /** Requests in flight on one connection. Default 5; an idempotent producer always uses 1. */
  maxInflights?: number
  /**
   * The largest answer a client accepts. A larger one closes the connection and fails its requests, and does so again
   * after a reconnect. Keep it well above `consumer.fetchMaxSize`. Unset: no limit.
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
   * How many times a consumer or the admin client sends a failed request again. Default 3. `false` gives none.
   * `true` retries without end, so start-up can wait without end for brokers that cannot be reached. A group join
   * whose coordinator is still loading is tried again until the rebalance timeout, whatever this says. The producer
   * has its own, `producer.retries`. From the environment write a number.
   */
  retries?: number | boolean
  /** How long a client waits before each retry. Default 1 second. `producer.retryDelay` wins for the producer. */
  retryDelay?: Duration
  /**
   * Has `@platformatic/kafka` check the options of every call. It then refuses a send whose value is `undefined`; and
   * start-up refuses a client or group id that is empty or holds whitespace, and a `keepAlive` span above 0 that is less
   * than 1 second. Default `false`.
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
 * The data one Kafka instance reads from the application's configuration tree, handed over with
 * `Kafka((k, { config }) => k.config(...))`. It holds settings only: what the instance runs on (serializers, the
 * retry strategy, the error classification, the recoverer, the error hooks, dead-letter options) is set on the builder.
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
   * The server name sent to a broker over TLS and checked against its certificate, in place of the broker's host name.
   * `false` sends none; the certificate is then checked against the host name. Default `true`: the host name, or none
   * for an IP address. From the environment only a name can be written: there `false` is read as a name.
   */
  tlsServerName?: string | boolean
  /** Producer settings. */
  producer?: KafkaProducerConfig
  /** Consumer settings. */
  consumer?: KafkaConsumerConfig
  /** Settings of every client of the instance. */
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
   * recoverer; its options are set with the builder's `deadLetter(...)`. The builder's `deadLetter(...)` says when the
   * topic must exist.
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
  /** Set when the instance has a schema registry: `serializers.value` and `deserializers.value` are then its own. */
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

/** Internal: the library's producer, with the generics the package pins. */
export type LibraryProducer = Producer<string, unknown, string, KafkaHeaderValue | undefined>

/** Settings of one send. Each one left unset keeps the instance's producer setting of the same name. */
export interface KafkaProduceOptions {
  /** How many replicas acknowledge the send. `leader` and `none` need `idempotent: false`. */
  acks?: KafkaProducerConfig['acks']
  /**
   * Gives the send a producer id and sequence numbers, so a request the producer retries is not written twice. On a
   * producer that is not idempotent it keeps that producer's `retries` and in-flight requests. Needs `acks: 'all'`.
   */
  idempotent?: boolean
  /** The codec the send's records are compressed with. */
  compression?: KafkaProducerConfig['compression']
  /**
   * How long the send may take before it rejects. A positive duration: 0 or less times the send out at once, unless
   * `client.strict` refuses it, and its records may still be written.
   */
  sendTimeout?: Duration
  /** Lets the broker create a topic the send names and that does not exist, when the broker allows it. */
  autocreateTopics?: boolean
  /** Sends a record again after refreshing the metadata when its partition moved to another broker. */
  repeatOnStaleMetadata?: boolean
}

/** What {@link KafkaProducer.asStream} takes: the settings of each batch's send, and how the stream batches. */
export interface KafkaProducerStreamOptions extends KafkaProduceOptions {
  /** Records the stream holds before a write waits. Default `batchSize`, so a piped source can fill a batch. */
  highWaterMark?: number
  /**
   * Most records in one batch. Default 100. It counts records, not bytes: the broker refuses a batch whose records for
   * one partition, once compressed, are larger than the topic's `max.message.bytes`. A send that fails destroys the
   * stream.
   */
  batchSize?: number
  /** How long a batch waits for more records. Default 10 milliseconds. */
  batchTime?: Duration
  /** Which `delivery-report` events the stream emits: none, one per batch, or one per record. Default `none`. */
  reportMode?: ProducerStreamReportModeValue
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
   * Subscribes to a library event of the consumer or of the streams it opens, to `consumer:heartbeat:end`, a heartbeat
   * the group accepted, to `lost`, a group membership the client gave up on or a member the broker refuses, whose
   * payload is `{ groupID, error }`, or to `assignments`, the partitions the consumer holds as a rebalance is reported,
   * or, with the `consumer` protocol, each time they change, whose `detail` is `{ generationId, assignments }`. A
   * stream event reaches only a listener subscribed before `consume()`. Optional — fakes may omit it.
   */
  on?(
    event: KafkaConsumerEvent | 'consumer:heartbeat:end' | 'lost' | 'assignments',
    listener: (payload: KafkaConsumerEventPayload) => void,
  ): void
  /** Reports the lag of the given topics every `interval`, as `consumer:lag` events, until the consumer closes. Optional — fakes may omit it. */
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

/**
 * The `@platformatic/kafka` events {@link KafkaListenerContainer} forwards, under the library's own names: those of a
 * consumer, and those of the stream it reads (`offsetRecovered`, `partitionError`, `fetchError`, `topicDeleted`).
 */
export type KafkaConsumerEvent = (typeof CONSUMER_EVENTS)[number] | (typeof STREAM_EVENTS)[number]

/**
 * Payload of a forwarded event: the consumer's group, and under `detail` the library's own payload, `undefined` for an
 * event that has none.
 */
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
  createProducer(config: ResolvedKafkaConfig): LibraryProducer
  /**
   * `config.consumer` holds the settings of the consumer to create: its listener's, over the instance's. `instance` is
   * the name of the Kafka instance it belongs to.
   */
  createConsumer(config: ResolvedKafkaConfig, groupID: string, instance: string): ConsumerClient
  /** Creates an admin client for topic provisioning. Optional — fakes/minimal setups may omit it. */
  createAdmin?(config: ResolvedKafkaConfig): AdminClient
}

export const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0

/** Internal: the options that are set. One left `undefined` is left out, so what lies under it applies. */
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
 * Checks a client or group id against the rule the library applies in strict mode, which for the producer is only at
 * the first send.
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
 * Checks a partition count a topic is created with, which the wire carries as a 32-bit integer.
 *
 * @throws ErrKafkaInvalidOption when it is not an integer from 1 to 2147483647.
 */
export function checkPartitions(option: string, value: number | undefined, solution: string): void {
  if (value !== undefined && !isIntegerIn(value, 1, INT32)) {
    throw new ErrKafkaInvalidOption(option, value, 'is not an integer from 1 to 2147483647', solution)
  }
}

/**
 * Internal: the `rebalanceTimeout` a consumer is created with; `undefined` leaves the library's default. The library
 * sends no heartbeat while a rebalance waits for commits, so unset, the wait is kept within the session.
 */
export function rebalanceTimeoutOf(consumer: KafkaConsumerConfig): Duration | undefined {
  if (consumer.rebalanceTimeout !== undefined || consumer.waitForPendingCommitsOnRebalance !== true) {
    return consumer.rebalanceTimeout
  }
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
 * A listener's consumer settings: the instance's, with the listener's own over them key by key, checked together. A
 * key the listener leaves `undefined` keeps the instance's.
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
 * @throws ErrKafkaInvalidOption when a count or `sasl.reauthFraction` is out of its range, or `fallbackMode` and
 * `fallbackDuration` do not go together.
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
  const registry = resolveRegistry(config)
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
      ...(registry === undefined ? {} : { value: registry.serializer }),
    },
    deserializers: {
      ...defaults.deserializers,
      ...config.deserializers,
      ...(registry === undefined ? {} : { value: registry.deserializer }),
    },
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
