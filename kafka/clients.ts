import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import {
  Admin,
  type BaseOptions,
  compatibilityPartitioner,
  Consumer,
  type ConsumerOptions,
  FetchIsolationLevels,
  findErrorBy,
  jsonSerializer,
  type MessagesStreamFallbackModeValue,
  MessagesStreamModes,
  type ProduceOptions,
  Producer,
  type ProducerOptions,
  stringDeserializer,
  stringSerializer,
} from '@platformatic/kafka'
import sjson from 'secure-json-parse'

import {
  type AdminClient,
  ACKS,
  type ConsumerClient,
  type ConsumerStream,
  type KafkaClientOptions,
  type KafkaClients,
  type KafkaConsumerEvent,
  type KafkaDeserializers,
  type KafkaHeaderValue,
  type KafkaProduceOptions,
  type KafkaSerializers,
  type LibraryProducer,
  rebalanceTimeoutOf,
  type ResolvedKafkaConfig,
  STREAM_EVENTS,
  type TopicSpec,
  withoutUnset,
} from './config.js'
import { ErrKafkaAuthentication, ErrKafkaSchemaFetch, ErrKafkaTopicProvisioning } from './errors.js'
import { KafkaClientOwner } from './observability/observability.js'

/** Writes a key as text, and a missing one as none. */
function textKeySerializer(key: unknown): Buffer | undefined {
  if (typeof key === 'string' || key === undefined || key === null) {
    return stringSerializer(key as string | undefined)
  }
  // The library would write the record without its key, and so to any partition.
  throw new TypeError(
    errMessage(`Cannot send a key of type ${typeof key}: without a schema to write it with, a key must be text`)
      .solutions(
        'Name its schema in metadata.schemas.key, on an instance with k.schemaRegistry(...)',
        'Or pass the key as text',
      )
      .build(),
  )
}

/** Writes a value as JSON, and a missing one as a tombstone. */
function jsonValueSerializer(value: unknown): Buffer | undefined {
  // The library writes null as the JSON text `null`, which deletes nothing from a compacted topic.
  return value === null || value === undefined ? undefined : jsonSerializer(value)
}

/** Default producer serializers: string keys and JSON values. */
export const defaultSerializers: KafkaSerializers = {
  key: textKeySerializer,
  value: jsonValueSerializer,
}

// A `__proto__` key refuses the value; a `constructor` key is data like any other.
const PARSE_OPTIONS = { protoAction: 'error', constructorAction: 'ignore' } as const

/**
 * Reads a value as JSON, refusing a `__proto__` key, which could set the prototype of an object it is copied onto.
 *
 * @throws SyntaxError for text that is not JSON, or that holds a `__proto__` key.
 */
function jsonValueDeserializer(data?: Buffer): unknown {
  if (!Buffer.isBuffer(data)) {
    return undefined
  }
  const text = data.toString('utf-8')
  // A leading byte order mark, which the secure parser strips, goes to `JSON.parse`, which refuses it.
  if (text.charCodeAt(0) === 0xfeff) {
    return JSON.parse(text) as unknown
  }
  return sjson.parse(text, undefined, PARSE_OPTIONS) as unknown
}

/** Default consumer deserializers: string keys, and JSON values that hold no `__proto__` key. */
export const defaultDeserializers: KafkaDeserializers = {
  key: stringDeserializer,
  value: jsonValueDeserializer,
}

/** Writes a header value: text as UTF-8, bytes as they are, and a missing value as a null header. */
export function headerValueSerializer(value?: KafkaHeaderValue): Buffer | undefined {
  if (typeof value === 'string') {
    return Buffer.from(value, 'utf8')
  }
  if (value === undefined || value === null || value instanceof Uint8Array) {
    return value
  }
  // The library would write a list as if it were bytes, and find any other value only while it writes the request.
  throw new TypeError(
    errMessage(`Cannot send a header value of type ${typeof value}: it is neither text nor bytes`)
      .solutions(
        'Have the write of k.headerMapper(...) make text or a Buffer of it',
        'Or pass it to the send as text or a Buffer',
      )
      .build(),
  )
}

/** Reads a header value as a copy of its bytes, so a record held or forwarded pins no fetch buffer. */
export function headerValueDeserializer(data?: Buffer): Buffer | undefined {
  return data === undefined ? undefined : Buffer.from(data)
}

const TOPIC_ALREADY_EXISTS = 36
const LOST_MEMBER_ERRORS = ['UNKNOWN_MEMBER_ID', 'FENCED_INSTANCE_ID'] as const

const ISOLATION_LEVELS = {
  read_committed: FetchIsolationLevels.READ_COMMITTED,
  read_uncommitted: FetchIsolationLevels.READ_UNCOMMITTED,
} as const

interface Emitter {
  on(event: string, listener: (payload: unknown) => void): unknown
}

// Durations become whole milliseconds, rounded up.
export const millis = (value: Duration | undefined): number | undefined =>
  value === undefined ? undefined : Math.ceil(value)

function clientTuning(client: KafkaClientOptions): Partial<BaseOptions> {
  return withoutUnset({
    timeout: millis(client.timeout),
    connectTimeout: millis(client.connectTimeout),
    requestTimeout: millis(client.requestTimeout),
    maxInflights: client.maxInflights,
    maxResponseBytes: client.maxResponseSize,
    keepAlive:
      client.keepAlive === undefined
        ? undefined
        : withoutUnset({
            initialDelay: millis(client.keepAlive.initialDelay),
            interval: millis(client.keepAlive.interval),
            count: client.keepAlive.count,
          }),
    connectionsMaxIdle: millis(client.connectionsMaxIdle),
    handleBackPressure: client.handleBackPressure,
    metadataMaxAge: millis(client.metadataMaxAge),
    knownBrokersMaxAge: millis(client.knownBrokersMaxAge),
    maxAbsentKnownBrokers: client.maxAbsentKnownBrokers,
    maxRetryErrors: client.maxRetryErrors,
    retries: client.retries,
    retryDelay: millis(client.retryDelay),
    strict: client.strict,
    socketFactory: client.socketFactory,
    metrics: client.metrics,
    apiVersions: client.apiVersions,
  })
}

/**
 * What every client connects with: the client id, the brokers, the `sasl`, `tls` and `tlsServerName` options, and the
 * instance's `client` settings.
 */
export function connectionOptions(config: ResolvedKafkaConfig): BaseOptions {
  return {
    clientId: config.clientId,
    bootstrapBrokers: config.brokers,
    ...config.connection.options(),
    ...clientTuning(config.client),
  }
}

type KafkaPartitioner = NonNullable<
  ProducerOptions<string, unknown, string, KafkaHeaderValue | undefined>['partitioner']
>

/**
 * Puts a keyed record where the Java client puts it, and deals the records without a key to their topic's partitions in
 * turn.
 */
function javaPartitioner(): KafkaPartitioner {
  const turns = new Map<string, number>()
  return (message, key) => {
    // The library's `compatibilityPartitioner` alone puts every record without a key on partition 0.
    if (Buffer.isBuffer(key)) {
      return compatibilityPartitioner(message, key)
    }
    const turn = turns.get(message.topic) ?? 0
    turns.set(message.topic, turn + 1)
    return turn
  }
}

/** The library's options of one send, without the unset ones. */
export function produceOptions(
  options: KafkaProduceOptions,
): ProduceOptions<string, unknown, string, KafkaHeaderValue | undefined> {
  return withoutUnset({
    acks: options.acks === undefined ? undefined : ACKS[options.acks],
    idempotent: options.idempotent,
    compression: options.compression,
    sendTimeout: millis(options.sendTimeout),
    autocreateTopics: options.autocreateTopics,
    repeatOnStaleMetadata: options.repeatOnStaleMetadata,
  })
}

/** The library's producer options. */
export function producerOptions(
  config: ResolvedKafkaConfig,
): ProducerOptions<string, unknown, string, KafkaHeaderValue | undefined> {
  const { producer } = config
  return {
    ...connectionOptions(config),
    serializers: { ...config.serializers, headerKey: stringSerializer, headerValue: headerValueSerializer },
    ...(config.registry === undefined ? {} : { beforeSerialization: config.registry.beforeSerialization }),
    acks: producer.acks,
    ...produceOptions({
      idempotent: producer.idempotent,
      compression: producer.compression,
      sendTimeout: producer.sendTimeout,
      autocreateTopics: producer.autocreateTopics,
      repeatOnStaleMetadata: producer.repeatOnStaleMetadata,
    }),
    partitioner: javaPartitioner(),
    // Always set: left unset, the library retries an idempotent producer without end.
    retries: producer.retries,
    ...(producer.linger === undefined ? {} : { linger: Math.ceil(producer.linger) }),
    ...(producer.retryDelay === undefined ? {} : { retryDelay: Math.ceil(producer.retryDelay) }),
    ...(producer.maxBatchSize === undefined ? {} : { batchMaxBytes: producer.maxBatchSize }),
    ...withoutUnset({
      maxBufferedMessages: producer.maxBufferedMessages,
      maxBufferedBytes: producer.maxBufferedSize,
      orderedSends: producer.orderedSends,
    }),
  }
}

/** The library's consumer options for one group. */
export function consumerOptions(
  config: ResolvedKafkaConfig,
  groupID: string,
): ConsumerOptions<string, unknown, string, Buffer> {
  const { consumer } = config
  const tuning: Record<string, number> = {}
  const set = (name: string, value: number | undefined): void => {
    if (value !== undefined) {
      tuning[name] = value
    }
  }
  set('sessionTimeout', consumer.sessionTimeout === undefined ? undefined : Math.ceil(consumer.sessionTimeout))
  set('rebalanceTimeout', millis(rebalanceTimeoutOf(consumer)))
  set('heartbeatInterval', consumer.heartbeatInterval === undefined ? undefined : Math.ceil(consumer.heartbeatInterval))
  set('maxWaitTime', consumer.fetchMaxWait === undefined ? undefined : Math.ceil(consumer.fetchMaxWait))
  set('minBytes', consumer.fetchMinSize)
  set('maxBytes', consumer.fetchMaxSize)
  set('maxBytesPerPartition', consumer.fetchMaxPartitionSize)
  set('fetchErrorBackoff', millis(consumer.fetchErrorBackoff))
  set('heartbeatStallTimeout', millis(consumer.heartbeatStallTimeout))
  set('leaveGroupTimeout', millis(consumer.leaveGroupTimeout))
  set('highWaterMark', consumer.highWaterMark)
  set('groupLostRejoinDelay', millis(consumer.groupLostRejoinDelay))
  return {
    ...connectionOptions(config),
    groupId: groupID,
    ...tuning,
    ...withoutUnset({
      clientRack: consumer.clientRack,
      checkCrcs: consumer.checkCrcs,
      autocreateTopics: consumer.autocreateTopics,
      recoverFetchErrors: consumer.recoverFetchErrors,
      keepPositionsOnRebalance: consumer.keepPositionsOnRebalance,
      waitForPendingCommitsOnRebalance: consumer.waitForPendingCommitsOnRebalance,
      isolationLevel: consumer.isolationLevel === undefined ? undefined : ISOLATION_LEVELS[consumer.isolationLevel],
      groupProtocol: consumer.groupProtocol,
      groupRemoteAssignor: consumer.groupRemoteAssignor,
      groupInstanceId: consumer.groupInstanceId,
      protocols: consumer.protocols === undefined ? undefined : [...consumer.protocols],
      partitionAssigner: consumer.partitionAssigner,
      partitionAssignerTopicsSelector: consumer.partitionAssignerTopicsSelector,
      protocolsMetadata: consumer.protocolsMetadata,
      assignmentUserData: consumer.assignmentUserData,
    }),
  }
}

/**
 * The error a start-up failure surfaces as: {@link ErrKafkaAuthentication} for the library's authentication error, the
 * error itself otherwise.
 */
export function authenticationFailure(error: unknown, config: ResolvedKafkaConfig): unknown {
  const { mechanism } = config.connection
  if (mechanism !== undefined && isAuthenticationFailure(error)) {
    return new ErrKafkaAuthentication(mechanism, { cause: error })
  }
  return error
}

function isAuthenticationFailure(error: unknown): boolean {
  return findErrorBy(error as Error, 'code', 'PLT_KFK_AUTHENTICATION') !== null
}

// The error id the broker answered with, when it answered with one.
function brokerErrorID(error: unknown): string | undefined {
  const protocol = findErrorBy(error as Error, 'code', 'PLT_KFK_PROTOCOL')
  return protocol !== null && typeof protocol.apiId === 'string' ? protocol.apiId : undefined
}

// What went wrong, for a provisioning error's first line: the broker's error id, or the library's message.
function reason(error: unknown): string {
  return brokerErrorID(error) ?? String((error as Error | undefined)?.message ?? error).replace(/\.$/, '')
}

/** Why a send failed, for an error's first line, without the error's own message, which may quote a record. */
export function sendFailure(error: unknown): string {
  if (error instanceof ErrKafkaSchemaFetch) {
    return `schema ${error.schemaID} could not be read from the schema registry`
  }
  const id = brokerErrorID(error)
  if (id !== undefined) {
    return id
  }
  if (isAuthenticationFailure(error)) {
    return 'the client could not authenticate'
  }
  if (findErrorBy(error as Error, 'code', 'PLT_KFK_BUFFER_FULL') !== null) {
    return 'the send would exceed the producer buffer limit'
  }
  if (findErrorBy(error as Error, 'code', 'PLT_KFK_NETWORK') !== null) {
    return 'the broker cannot be reached'
  }
  return 'the producer rejected the records'
}

/** The factory of the real `@platformatic/kafka` clients. */
export const defaultKafkaClients: KafkaClients = {
  // The casts pin the library's generics to string keys and JSON values.
  createProducer(config: ResolvedKafkaConfig): LibraryProducer {
    return new Producer(producerOptions(config) as never) as unknown as LibraryProducer
  },

  createConsumer(config: ResolvedKafkaConfig, groupID: string, instance: string): ConsumerClient {
    // The library calls the assigner where nothing catches what it throws, which would end the process, and takes no
    // failure from it. So the group is assigned nothing, and this consumer fails with what was thrown.
    let refused: { readonly error: unknown } | undefined
    let opened: { destroy(error: unknown): void } | undefined
    const { partitionAssigner, groupProtocol } = config.consumer
    const brokerAssigned = groupProtocol === 'consumer'
    const guarded: typeof partitionAssigner =
      partitionAssigner === undefined
        ? undefined
        : (...args) => {
            try {
              return partitionAssigner(...args)
            } catch (error) {
              refused = { error }
              opened?.destroy(error)
              return []
            }
          }
    const options = {
      ...consumerOptions(config, groupID),
      ...withoutUnset({ partitionAssigner: guarded }),
      context: new KafkaClientOwner(instance, groupID),
    }
    const consumer = new Consumer(options as never)
    const streamListeners: Array<[string, (payload: unknown) => void]> = []

    return {
      async consume(options): Promise<ConsumerStream> {
        // Typed with the library's own union, so a value it does not accept fails the build, not a consumer.
        const fallbackMode: MessagesStreamFallbackModeValue = options.fallbackMode
        // `committed` resumes from the group's committed offsets; `fallbackMode` covers partitions without one.
        const consumeOptions: Record<string, unknown> = {
          topics: options.topics,
          autocommit: typeof options.autocommit === 'number' ? Math.ceil(options.autocommit) : options.autocommit,
          mode: MessagesStreamModes.COMMITTED,
          fallbackMode,
          // Set whenever the mode is `duration`: `resolveConfig` checked it.
          ...(fallbackMode === 'duration' ? { fallbackDuration: millis(config.fallbackDuration) } : {}),
          // Only for commits made one by one: with autocommit, it would have a rebalance commit records nobody handled.
          ...(options.autocommit === false && config.consumer.commitLinger !== undefined
            ? { commitLinger: millis(config.consumer.commitLinger) }
            : {}),
          // Header keys are text and values bytes, whatever key and value deserializers the listener uses.
          deserializers: {
            ...options.deserializers,
            headerKey: stringDeserializer,
            headerValue: headerValueDeserializer,
          },
          ...(options.beforeDeserialization === undefined
            ? {}
            : { beforeDeserialization: options.beforeDeserialization }),
        }
        // A consumer closed while it joins its group still hands over a stream, whose first offset lookup then fails
        // before anyone can listen for its error. Closed in the callback, before that lookup runs, the stream just ends.
        return new Promise<ConsumerStream>((resolve, reject) => {
          consumer.consume(consumeOptions as never, (error, created) => {
            if (error) {
              reject(error)
              return
            }
            const emitter = created as unknown as Emitter
            for (const [name, forward] of streamListeners) {
              emitter.on(name, forward)
            }
            const stream = created as unknown as ConsumerStream
            if (refused !== undefined) {
              const { error: thrown } = refused
              const fail = (): void => reject(thrown)
              stream.close().then(fail, fail)
            } else if (consumer.closed) {
              stream.close().then(() => resolve(stream), reject)
            } else {
              opened = created as unknown as typeof opened
              resolve(stream)
            }
          })
        })
      },
      close(force?: boolean): Promise<void> {
        return consumer.close(force)
      },
      on(event: KafkaConsumerEvent | 'consumer:heartbeat:end' | 'lost' | 'assignments', listener): void {
        if (event === 'lost') {
          // The library reports a membership it gave up on as `consumer:group:lost`, and as `error` too when a
          // heartbeat started the rejoin. An `error` nobody listens for is thrown.
          consumer.on('consumer:group:lost', ({ error }) => listener({ groupID, error }))
          consumer.on('error', error => listener({ groupID, error }))
          if (brokerAssigned) {
            // The broker removed the member, or another one took its instance id. The library repeats the refused
            // heartbeat.
            consumer.on('consumer:heartbeat:error', ({ error }) => {
              if (LOST_MEMBER_ERRORS.some(id => findErrorBy(error, 'apiId', id) !== null)) {
                listener({ groupID, error })
              }
            })
          }
          return
        }
        if (event === 'assignments') {
          if (brokerAssigned) {
            // No event says that the assignments changed. The library starts a heartbeat once it installed them, and
            // the stream has its offsets before it reads a partition it gained, which that heartbeat may come after.
            let reported: Consumer['assignments'] = null
            const report = (): void => {
              const { assignments, memberEpoch } = consumer
              // The library stamps its records with it, and leaves it 0 here. A partition that left comes back at a
              // higher epoch.
              consumer.generationId = memberEpoch
              if (assignments === reported) {
                return
              }
              reported = assignments
              listener({ groupID, detail: { generationId: memberEpoch, assignments } })
            }
            consumer.on('consumer:heartbeat:start', report)
            streamListeners.push(['offsets', report])
            return
          }
          consumer.on('consumer:group:rebalance', () => {
            const { generationId, assignments } = consumer
            listener({ groupID, detail: { generationId, assignments } })
          })
          return
        }
        const forward = (payload: unknown): void => listener({ groupID, detail: payload })
        // A stream event is subscribed on each stream the consumer opens, which does not exist yet.
        if ((STREAM_EVENTS as readonly string[]).includes(event)) {
          streamListeners.push([event, forward])
          return
        }
        ;(consumer as unknown as Emitter).on(event, forward)
      },
      startLagMonitoring(topics: string[], interval: Duration): void {
        consumer.startLagMonitoring({ topics }, Math.ceil(interval))
      },
    }
  },

  createAdmin(config: ResolvedKafkaConfig): AdminClient {
    const admin = new Admin(connectionOptions(config))

    return {
      async createTopics(topics: TopicSpec[]): Promise<void> {
        // Every request settles before this rejects: a caller that closes the admin client never closes it under a
        // request in flight.
        const results = await Promise.allSettled(
          topics.map(spec =>
            admin.createTopics({
              topics: [spec.topic],
              partitions: spec.partitions,
              ...(spec.replicas === undefined ? {} : { replicas: spec.replicas }),
            }),
          ),
        )
        for (const [index, result] of results.entries()) {
          if (result.status === 'fulfilled') {
            continue
          }
          const error: unknown = result.reason
          // Provisioning is idempotent: a topic that already exists is what it would have created.
          if (findErrorBy(error as Error, 'apiCode', TOPIC_ALREADY_EXISTS) !== null) {
            continue
          }
          if (isAuthenticationFailure(error)) {
            throw error
          }
          throw new ErrKafkaTopicProvisioning('create', topics[index]!.topic, reason(error), { cause: error })
        }
      },
      async partitionCounts(topics: string[]): Promise<Map<string, number>> {
        // Every request settles before this rejects: a caller that closes the admin client never closes it under a
        // request in flight.
        const results = await Promise.allSettled(topics.map(topic => admin.metadata({ topics: [topic] })))
        const counts = new Map<string, number>()
        for (const [index, result] of results.entries()) {
          const topic = topics[index]!
          if (result.status === 'fulfilled') {
            const info = result.value.topics.get(topic)
            if (info !== undefined) {
              counts.set(topic, info.partitionsCount)
            }
            continue
          }
          const error: unknown = result.reason
          // The library's answer for a topic that does not exist yet carries no other marker than this message.
          if (isUnknownTopic(error, topic)) {
            continue
          }
          if (isAuthenticationFailure(error)) {
            throw error
          }
          throw new ErrKafkaTopicProvisioning('describe', topic, reason(error), { cause: error })
        }
        return counts
      },
      close(): Promise<void> {
        return admin.close()
      },
    }
  },
}

function isUnknownTopic(error: unknown, topic: string): boolean {
  const user = error as { code?: unknown; message?: unknown } | undefined
  return user?.code === 'PLT_KFK_USER' && user.message === `Unknown topic ${topic}.`
}
