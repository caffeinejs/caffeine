import {
  FeatureBuilder,
  kFeatureName,
  type BootstrapKit,
  type FeatureConfigureKit,
  type FeatureConfigurer,
  type StopKit,
} from '@caffeinejs/application'
import { HealthIndicator } from '@caffeinejs/application/health'
import { Logger, newNoopLogger } from '@caffeinejs/application/logger'
import { $i, type AbstractCtor, type NamedToken, Scopes, token } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import type { ConfluentSchemaRegistry } from '@platformatic/kafka'

import { KafkaAdmin } from './admin.js'
import { connectionOptions, defaultDeserializers, defaultSerializers } from './clients.js'
import {
  type KafkaConsumerOptions,
  type KafkaProducerConfig,
  type KafkaAckMode,
  type KafkaClientOptions,
  type KafkaClients,
  type KafkaConfig,
  type KafkaDeserializers,
  type KafkaFallbackMode,
  type ResolvedKafkaConfig,
  type KafkaSerializers,
  resolveConfig,
  type TopicProvisioning,
} from './config.js'
import { type KafkaSASLOptions, type KafkaTLSOptions, tlsFromConfig } from './connection.js'
import { KafkaListenerContainer } from './consumer/consumer.js'
import { assertHandlers, findHandlers, Handlers } from './consumer/handlers.js'
import { type ErrKafkaSend, ErrKafkaMissingBrokers } from './errors.js'
import { KafkaHealthIndicator, type KafkaHealthOptions } from './health.js'
import type { KafkaErrorDetail, KafkaFailure, KafkaRecordEvent } from './observability/observability.js'
import { KafkaProducer } from './producer.js'
import type { DeadLetterOptions, ErrorClassifier, KafkaRecoverer, RetryPolicy } from './retry/error_handling.js'
import { retryTopics, type RetryStrategy, type RetryTopicOptions } from './retry/retry.js'
import type { KafkaRuntime } from './runtime.js'
import {
  DEFAULT_INSTANCE,
  IKafkaAdmin,
  IKafkaListenerContainer,
  IKafkaProducer,
  kListenerContainer,
} from './symbols.js'

/**
 * Fluent configuration for one (optionally named) Kafka integration. Follows the repo feature-builder
 * convention (`.install(Kafka(k => k.brokers(...).groupID(...)))`): it accumulates settings, then at `bootstrap()`
 * time its `configure()` binds this instance's runtime, `KafkaProducer`, `KafkaListenerContainer` and `KafkaAdmin`
 * into the container under per-instance keys. A second integration is `.install(Kafka('orders', k => ...))`.
 *
 * A fluent method is the last word: the block {@link config} is handed fills in only what the fluent methods leave
 * unset.
 */
export class KafkaBuilder<C = unknown> extends FeatureBuilder<C> {
  get [kFeatureName](): string {
    return this.#name === DEFAULT_INSTANCE ? 'kafka' : `kafka:${this.#name}`
  }

  #config: Partial<KafkaConfig> | undefined
  readonly #name: string
  readonly #handlersKey: NamedToken<Handlers>
  readonly #clients: KafkaClients
  #brokers?: string | readonly string[]
  #clientID?: string
  #sasl?: KafkaSASLOptions
  #tls?: boolean | KafkaTLSOptions
  #producer?: KafkaProducerConfig
  #consumer?: KafkaConsumerOptions
  #client?: KafkaClientOptions
  #tlsServerName?: string | boolean
  #groupID?: string
  #serializers?: KafkaSerializers
  #deserializers?: KafkaDeserializers
  #schemaRegistry?: ConfluentSchemaRegistry<any, any, any, any>
  #ackMode?: KafkaAckMode
  #drainTimeout?: Duration
  #fallbackMode?: KafkaFallbackMode
  #fallbackDuration?: Duration
  #retry?: RetryPolicy
  #retryStrategy?: RetryStrategy
  #topicProvisioning?: TopicProvisioning
  #deadLetter?: DeadLetterOptions | boolean
  #notRetryable?: AbstractCtor<Error>[]
  #retryable?: AbstractCtor<Error>[]
  #classifier?: ErrorClassifier
  #recoverer?: KafkaRecoverer
  #maxRecoveryFailures?: number
  #concurrency?: number
  #maxBuffered?: number
  #errorDetail?: KafkaErrorDetail
  #lagInterval?: Duration
  #logger?: Logger | false
  #onFailure?: (failure: KafkaFailure) => void
  #onSendError?: (error: ErrKafkaSend) => void
  #wrap?: <T>(event: KafkaRecordEvent, fn: () => T) => T
  #health = false
  #disconnectGrace?: Duration

  constructor(clients: KafkaClients, name: string = DEFAULT_INSTANCE, configure?: FeatureConfigurer<never, C>) {
    super(configure)
    this.#clients = clients
    this.#name = name
    this.#handlersKey = token<Handlers>(Symbol(`@caffeinejs/kafka:handlers:${name}`))
  }

  /**
   * Reads the settings from a node of the configuration tree, e.g. `config.app.kafka`, or from an object written
   * in code. Fills in what the fluent methods leave unset.
   */
  config(config: Partial<KafkaConfig>): this {
    this.#config = config
    return this
  }

  /** One or more `host:port` bootstrap brokers. Required. */
  brokers(brokers: string | readonly string[]): this {
    this.#brokers = brokers
    return this
  }

  /** Client identifier reported to the broker. */
  clientID(clientID: string): this {
    this.#clientID = clientID
    return this
  }

  /**
   * SASL credentials, or a token, for the producer, every consumer and the admin client. `PLAIN` sends the password and
   * `OAUTHBEARER` the token as they are: without {@link tls}, anyone on the network path can read them.
   *
   * Only code can give a credential function, `authenticate` and `authBytesValidator`. Replaces any `sasl` the
   * configuration block sets, whole: spread the block's to keep its other settings.
   *
   * @example
   * ```ts
   * k.sasl({ mechanism: 'OAUTHBEARER', token: () => tokens.current() })
   * ```
   */
  sasl(options: KafkaSASLOptions): this {
    this.#sasl = options
    return this
  }

  /**
   * TLS for the producer, every consumer and the admin client: `true` with the system's CAs, `false` for none, or the
   * settings. Takes Node's own TLS options, such as a Buffer `key` or `pfx`, and also `caFile`, `certFile` and
   * `keyFile`, read once at start-up. The server name is set with {@link tlsServerName}. `rejectUnauthorized: false`
   * turns certificate checks off, which only code can do: a configuration block keeps only the PEM fields of
   * `KafkaTLSConfig`. Replaces any `tls` the block sets.
   *
   * @example
   * k.tls({ ca: readFileSync('ca.pem', 'utf8'), certFile: '/etc/kafka/client.pem', keyFile: '/etc/kafka/client.key' })
   */
  tls(options: boolean | KafkaTLSOptions): this {
    this.#tls = options
    return this
  }

  /**
   * The server name sent to a broker over TLS and checked against its certificate, in place of the broker's host name.
   * `false` sends none. Without {@link tls} it does nothing. Replaces any `tlsServerName` the block sets.
   */
  tlsServerName(name: string | boolean): this {
    this.#tlsServerName = name
    return this
  }

  /**
   * Producer settings, as {@link KafkaProducerConfig} says. The producer is idempotent with acks `all` by default;
   * `acks` `leader` or `none` needs `idempotent: false`. Replaces any `producer` the block sets.
   */
  producer(options: KafkaProducerConfig): this {
    this.#producer = options
    return this
  }

  /**
   * Consumer settings, for every consumer of this instance, and what only code can give, such as `partitionAssigner`.
   * Replaces any `consumer` the block sets: spread the block to keep it.
   *
   * @example
   * Kafka((k, { config }) =>
   *   k.config(config.kafka).consumer({ ...config.kafka.consumer, partitionAssigner: roundRobinAssigner }),
   * )
   */
  consumer(options: KafkaConsumerOptions): this {
    this.#consumer = options
    return this
  }

  /**
   * Settings of the producer, every consumer and the admin client: timeouts, connections and metadata, and what only
   * code can give, such as `socketFactory` and `metrics`. Replaces any `client` the block sets: spread the block to
   * keep it.
   *
   * @example
   * Kafka((k, { config }) =>
   *   k.config(config.kafka).client({ ...config.kafka.client, metrics: { client: prom, registry } }),
   * )
   */
  client(options: KafkaClientOptions): this {
    this.#client = options
    return this
  }

  /** Default consumer group id for listeners that do not declare their own. */
  groupID(groupID: string): this {
    this.#groupID = groupID
    return this
  }

  /** Overrides the default producer serializers (`{ key: string, value: json }`). */
  serializers(serializers: KafkaSerializers): this {
    this.#serializers = serializers
    return this
  }

  /** Overrides the default consumer deserializers (`{ key: string, value: json }`). */
  deserializers(deserializers: KafkaDeserializers): this {
    this.#deserializers = deserializers
    return this
  }

  /**
   * Encodes and decodes record values with the schemas of a Confluent-compatible registry: Avro, Protobuf or JSON
   * Schema. The registry object holds the URL, the credentials and the retries, and caches each schema it fetched.
   *
   * A record names its schema by id, in `metadata.schemas.value` of the record, or of the options of `send`; without one
   * its value is written as JSON. A `null` value is written as a tombstone, and a tombstone is read as `undefined`. Keys
   * and headers never go through the registry: a key written with a schema is not decoded.
   *
   * A value whose Avro schema is only `bytes` is a `Buffer`, written and read with no length before it, as Confluent's
   * Java serializer does. A plain `@platformatic/kafka` client writes the length first, so the two do not exchange values
   * of such a schema: a value it wrote is read with the bytes of that length in front, and no error, and it can read one
   * written here as other bytes, with no error either.
   *
   * Every listener of the instance then expects values written with a schema; one that reads a topic without schemas
   * sets its own `deserializers.value`. A value in another format, or whose schema the registry does not know, goes,
   * without running the listener, to recovery as `ErrKafkaDeserialization`: the recoverer, or the listener's
   * dead-letter topic.
   *
   * Any other failure to read a schema, such as a registry that is down or a schema that does not compile, says nothing
   * about the record: the consumer closes, and reopens after a backoff from the group's committed offset, or by
   * `fallbackMode` when the group has none (`latest` then skips the record, and `duration` one that grew too old).
   * Under `ackMode: 'auto'` the library may already have committed it. `timeout` of the registry object is for one
   * attempt, at most `retries` + 1 of them with `retryDelay` in between; more retries ride out a longer outage without
   * leaving the group.
   *
   * Protobuf needs `protobufTypeMapper` on the registry object, to name the message of a schema. Protobuf imports are not
   * supported, `google/protobuf/timestamp.proto` and the like included: each value of a message that uses an imported type
   * goes to recovery the same way, and so does each value when the mapper names a message the schema lacks.
   *
   * A JSON schema does not compile by default when it has the `$id` of another version, or anything that Ajv's strict
   * mode refuses, such as a `format`, an unknown keyword, a `type` that lists more than one type besides `null`, or a
   * `required` property that `properties` does not define. With `jsonAjvOptions`, `addUsedSchema: false` allows a
   * repeated `$id`, and `strict: false` the others. A `format` is then not checked: pass `formats` to check it.
   *
   * `@platformatic/kafka` marks its registry as experimental, and prints a process warning when it is used.
   *
   * @throws ErrKafkaSchemaRegistryConflict at start, when `serializers` or `deserializers` also sets `value`.
   *
   * @example
   * k.schemaRegistry(new ConfluentSchemaRegistry({ url: 'http://localhost:8081' }))
   *
   * kafkaProducer.sendMessage({ topic: 'orders', key: 'o-1', value: order, metadata: { schemas: { value: 42 } } })
   */
  schemaRegistry(registry: ConfluentSchemaRegistry<any, any, any, any>): this {
    this.#schemaRegistry = registry
    return this
  }

  /**
   * Commit strategy: `record` (default) commits each record once its listener settled, `manual` commits on
   * `ctx.ack()`, and `auto` hands offsets to `@platformatic/kafka` autocommit.
   */
  ackMode(mode: KafkaAckMode): this {
    this.#ackMode = mode
    return this
  }

  /**
   * Where a consumer group with no committed offset starts reading, as {@link KafkaFallbackMode} says. Default
   * `earliest`. Retry consumers fall back to `earliest` regardless. Replaces any `fallbackMode` and `fallbackDuration`
   * the block sets.
   */
  fallbackMode(mode: Exclude<KafkaFallbackMode, 'duration'>): this
  /**
   * Starts a partition with no committed offset at its first record not older than `duration`, or at its end when
   * there is none. Retry consumers fall back to `earliest` regardless.
   *
   * @example
   * k.fallbackMode('duration', 7 * Day)
   */
  fallbackMode(mode: 'duration', duration: Duration): this
  fallbackMode(mode: KafkaFallbackMode, duration?: Duration): this {
    this.#fallbackMode = mode
    this.#fallbackDuration = duration
    return this
  }

  /**
   * How long `stop()` waits for in-flight records and their commits before closing the consumers. Default
   * `20 * Second`. It waits less when the application's `shutdownTimeout` leaves less, keeping 2 seconds of it to close.
   */
  drainTimeout(timeout: Duration): this {
    this.#drainTimeout = timeout
    return this
  }

  /** Instance-default retry policy for failing handlers (blocking, in-process retry). */
  retry(policy: RetryPolicy): this {
    this.#retry = policy
    return this
  }

  /** Sets an explicit instance-default retry strategy (blocking, retry-topics, or custom); overrides `retry`. */
  retryStrategy(strategy: RetryStrategy): this {
    this.#retryStrategy = strategy
    return this
  }

  /**
   * Non-blocking retry via per-level topics (`${topic}-${groupID}-retry-N`), then recovery: the dead-letter topic under
   * `deadLetter`.
   */
  retryTopics(policy: RetryPolicy, options?: RetryTopicOptions): this {
    this.#retryStrategy = retryTopics(policy, options)
    return this
  }

  /**
   * Configures auto-creation of the retry topics a non-blocking retry strategy declares, and of its dead-letter topic
   * when `deadLetter` publishes to it (partitions/replicas, or opt-out).
   */
  topicProvisioning(options: TopicProvisioning): this {
    this.#topicProvisioning = options
    return this
  }

  /**
   * Enables dead-letter recovery (default `${topic}-${groupID}.DLT`) once retries are exhausted, or when a record is
   * refused before the listener ran.
   *
   * The topic must exist, unless `producer.autocreateTopics` has the broker create it. It is created at start only when
   * the retry strategy declares it, as `retryTopics` does; blocking retry declares none, and naming a topic with
   * `topic` does not have it created. While the topic is missing the publish fails, and what follows is what
   * {@link recoverer} says of a recoverer that rejects.
   */
  deadLetter(options: DeadLetterOptions | boolean = true): this {
    this.#deadLetter = options
    return this
  }

  /** Exceptions that must never be retried. */
  notRetryable(...errors: AbstractCtor<Error>[]): this {
    this.#notRetryable = [...(this.#notRetryable ?? []), ...errors]
    return this
  }

  /** If set, only these exceptions are retried. */
  retryable(...errors: AbstractCtor<Error>[]): this {
    this.#retryable = [...(this.#retryable ?? []), ...errors]
    return this
  }

  /** Full control over retry classification; wins over `notRetryable`/`retryable`. */
  classifier(classifier: ErrorClassifier): this {
    this.#classifier = classifier
    return this
  }

  /**
   * Terminal recoverer invoked after retries are exhausted, and for a record refused before the listener ran
   * (`ErrKafkaDeserialization`, `ErrKafkaInvalidValue`, `ErrKafkaInvalidRetryAttempt`). Overrides the built-in
   * dead-letter recoverer. No topic is created for it: one it publishes to must exist, unless
   * `producer.autocreateTopics` has the broker create it for a send of this instance.
   *
   * Under the `record` and `manual` ack modes, when it rejects, until `maxRecoveryFailures` is reached, the record
   * stays uncommitted, the consume loop fails, and the reopened consumer reads again from the group's committed offset,
   * or by `fallbackMode` when the group has none (`latest` then skips the record, and `duration` one that grew too
   * old). Under `auto` the library may already have committed the record, so it may not be redelivered.
   */
  recoverer(recoverer: KafkaRecoverer): this {
    this.#recoverer = recoverer
    return this
  }

  /**
   * How many failed deliveries of one record recovery may have before the engine commits it as recovered.
   *
   * Counted while the record's partition stays with this consumer: a partition it loses starts the count over.
   */
  maxRecoveryFailures(count: number): this {
    this.#maxRecoveryFailures = count
    return this
  }

  /**
   * Records of one partition handled at once.
   *
   * Default 1: each partition in offset order, partitions in parallel. Above 1, records with the same key stay in
   * order, and a record without a key waits for every earlier record of its partition and holds back later ones. Under
   * `record` and `manual` ack modes a record is committed only once every earlier record of its partition settled;
   * under `auto` the library commits. A record that leaves for a retry topic no longer holds back later records of its
   * key.
   */
  concurrency(concurrency: number): this {
    this.#concurrency = concurrency
    return this
  }

  /**
   * Records a consumer holds ahead of its commits: read and not started, or finished while an earlier record of their
   * partition still runs. Past it the consumer stops reading, which holds back every partition it reads. Default 1024.
   */
  maxBuffered(maxBuffered: number): this {
    this.#maxBuffered = maxBuffered
    return this
  }

  /**
   * What a failure's error keeps in this instance's log lines, as {@link KafkaErrorDetail} says. Default `message`.
   * Replaces any `errorDetail` the block sets.
   */
  errorDetail(detail: KafkaErrorDetail): this {
    this.#errorDetail = detail
    return this
  }

  /**
   * How often each main consumer of this instance reports its lag, to `observeLag` of `@caffeinejs/kafka/otel` and as
   * the `consumer:lag` event of `KafkaListenerContainer`. Unset: not monitored. Each run asks the broker for the
   * topics' end offsets. Replaces any `lagInterval` the block sets.
   */
  lagInterval(interval: Duration): this {
    this.#lagInterval = interval
    return this
  }

  /**
   * The logger this instance writes its own records to, or `false` to write none. A given logger is used as it is.
   *
   * Left unset, it is the application logger's child named `kafka`, or `kafka:<name>` for a named instance.
   */
  logger(logger: Logger | false): this {
    this.#logger = logger
    return this
  }

  /**
   * Observes every failure of a record, once per failure and at every stage (`KafkaFailureStage`): for logs and
   * metrics. It gets the original error, whatever `errorDetail` says. It cannot change the outcome, and it is not
   * awaited: what it throws, or a promise it returns rejects with, is ignored.
   *
   * A batch that fails as a whole is one call, and `failure.records` holds all its records.
   */
  onFailure(handler: (failure: KafkaFailure) => void): this {
    this.#onFailure = handler
    return this
  }

  /**
   * Observes every send of `KafkaProducer.send`, `sendMessage` and `sendBatch` (and so of `KafkaContext.send`), and
   * each batch of `KafkaProducer.asStream()`, that fails with {@link ErrKafkaSend}, with that error: for logs and metrics. It cannot change the outcome, and it is not
   * awaited: what it throws, or a promise it returns rejects with, is ignored. Handle a failed send, a fallback
   * included, where the send is awaited. Retry and dead-letter forwards and `producer()` do not reach it.
   */
  onSendError(handler: (error: ErrKafkaSend) => void): this {
    this.#onSendError = handler
    return this
  }

  /**
   * Runs each record's, or each batch's, delivery of this instance inside a context, such as an `AsyncLocalStorage`
   * store. `wrapper` enters the context, calls `fn` at once and returns what `fn` returns: it cannot await before
   * `fn`. Everything the delivery starts runs inside it: the listeners, in-process retries and their backoffs, sends,
   * retry-topic forwards, the recoverer and the dead-letter publish. Reading the record runs outside, and so does
   * committing it, but for an `ack()` of a listener of single records under `ackMode: 'auto'`, which commits at once.
   * A later call replaces an earlier one.
   *
   * For a batch, `event.record` is the first record only: what it says, such as a tenant in a header, may be wrong for
   * the others, which are in `event.records`.
   *
   * The record is delivered once whatever `wrapper` does. When it throws before it calls `fn`, or never calls it, the
   * delivery runs outside the context. The instance logs a wrapper that throws or never calls `fn`, once.
   *
   * @example
   * const origin = new AsyncLocalStorage<string>()
   * k.wrap((event, fn) => origin.run(`${event.topic}/${event.partition}`, fn))
   *
   * @example
   * // Opens a request scope per delivery, for handlers of `Scopes.REQUEST`. `Keys` comes from `@caffeinejs/di`.
   * // Kafka does not wait for the scope to end: an asynchronous `onDestroy` may still run when the record is committed,
   * // and its failure is not reported. Do in the listener what must finish first.
   * const app = createApplication()
   * app.install(
   *   Kafka(k =>
   *     k.wrap((_event, fn) => app.container.get(Keys.kRequestScopeManager).run(fn) as ReturnType<typeof fn>),
   *   ),
   * )
   */
  wrap(wrapper: <T>(event: KafkaRecordEvent, fn: () => T) => T): this {
    this.#wrap = wrapper
    return this
  }

  /**
   * Adds this instance's consumers to the application's readiness check. Off by default.
   *
   * Readiness only, never liveness: restarting the process does not bring a broker back. Each instance decides for
   * itself, so one can report while another stays out of readiness.
   */
  health(options: boolean | KafkaHealthOptions = true): this {
    if (typeof options === 'boolean') {
      this.#health = options
      return this
    }
    this.#health = true
    this.#disconnectGrace = options.disconnectGrace
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const config = this.#resolve()
    const rKey = token<KafkaRuntime>(Symbol(`@caffeinejs/kafka:runtime:${this.#name}`))
    const logger = this.#logger
    const tKey = IKafkaProducer(this.#name)

    // Every binding here names its scope: each is one per instance, whatever the container's default scope.
    kit.container.bind(rKey, t =>
      t
        .toFunction(
          (appLogger): KafkaRuntime => ({
            name: this.#name,
            config,
            clients: this.#clients,
            log: resolveLogger(logger, appLogger, this[kFeatureName]),
          }),
          [Logger],
        )
        .lifetime(Scopes.SINGLETON),
    )

    // The default instance's KafkaProducer is bound under the KafkaProducer class (so it can be injected by
    // type), carrying tKey as a name alias. Named instances bind under their name key only.
    if (this.#name === DEFAULT_INSTANCE) {
      kit.container.bind(KafkaProducer, t =>
        t
          .toClass(KafkaProducer, [rKey])
          .names(tKey)
          .lifetime(Scopes.SINGLETON)
          .preDestroy(kafkaProducer => kafkaProducer.close()),
      )
    } else {
      kit.container.bind(tKey, t =>
        t
          .toClass(KafkaProducer, [rKey])
          .lifetime(Scopes.SINGLETON)
          .preDestroy(kafkaProducer => kafkaProducer.close()),
      )
    }

    // Bound as a class, its constructor given the library's options. Built at start-up, which opens no connection, so
    // the container closes it even when it is first asked for in another component's destroy hook.
    const aKey = IKafkaAdmin(this.#name)
    const adminOptionsOf = $i.just(connectionOptions(config))
    if (this.#name === DEFAULT_INSTANCE) {
      kit.container.bind(KafkaAdmin, t =>
        t
          .toClass(KafkaAdmin, [adminOptionsOf])
          .names(aKey)
          .lifetime(Scopes.SINGLETON)
          .preDestroy(admin => admin.close()),
      )
    } else {
      kit.container.bind(aKey, t =>
        t
          .toClass(KafkaAdmin, [adminOptionsOf])
          .lifetime(Scopes.SINGLETON)
          .preDestroy(admin => admin.close()),
      )
    }

    const cKey = IKafkaListenerContainer(this.#name)

    kit.container.bind(this.#handlersKey, t =>
      t
        .toClass(Handlers, [$i.just(this.#name), $i.just(kit.config), $i.just(() => findHandlers(kit.container))])
        .lifetime(Scopes.SINGLETON),
    )

    // The default instance's engine is bound under the KafkaListenerContainer class, so it can be injected by type,
    // carrying cKey as a name alias. Named instances bind under their name key only. The binding also stops the
    // engine on `container.dispose()`, which stops one somebody started by hand without `run()`.
    if (this.#name === DEFAULT_INSTANCE) {
      kit.container.bind(KafkaListenerContainer, t =>
        t
          .toClass(KafkaListenerContainer, [rKey, tKey, this.#handlersKey])
          .names(cKey, kListenerContainer)
          .lifetime(Scopes.SINGLETON)
          .preDestroy(engine => engine.stop()),
      )
    } else {
      kit.container.bind(cKey, t =>
        t
          .toClass(KafkaListenerContainer, [rKey, tKey, this.#handlersKey])
          .names(kListenerContainer)
          .lifetime(Scopes.SINGLETON)
          .preDestroy(engine => engine.stop()),
      )
    }

    // Checked whenever something asks the application's `ApplicationHealth` — the HTTP probes, a Watt check — and then
    // it is what makes readiness mean "consuming".
    if (this.#health) {
      kit.container.bind(token<KafkaHealthIndicator>(Symbol(`@caffeinejs/kafka:health:${this.#name}`)), t =>
        t
          .toClass(KafkaHealthIndicator, [cKey, $i.just(this[kFeatureName])])
          .lifetime(Scopes.SINGLETON)
          .extends(HealthIndicator),
      )
    }
  }

  protected override bootstrap({ container }: BootstrapKit<C>): void {
    // Every install checks every handler, so a wrong one fails start-up before any instance consumes.
    assertHandlers(
      findHandlers(container),
      container.getMany(kListenerContainer).map(engine => engine.name),
    )
    // Read here, not at the start: a listener whose configuration throws fails start-up before any instance consumes.
    container.get(this.#handlersKey).load()
  }

  protected override onRun({ container }: BootstrapKit<C>): Promise<void> {
    return container.get(IKafkaListenerContainer(this.#name)).start()
  }

  protected override onStop({ container, timeLeft }: StopKit<C>): Promise<void> {
    return container.get(IKafkaListenerContainer(this.#name)).stop(timeLeft)
  }

  /**
   * The builder's settings, with the configured ones filling in what the builder left unset, plus everything a
   * configuration tree cannot carry.
   *
   * @throws ErrKafkaMissingBrokers when no broker was named from either side. Checked here rather than on the
   *   builder: the brokers may arrive from either, so this is the first moment the answer is known.
   */
  #resolve(): ResolvedKafkaConfig {
    const configured = this.#brokers ?? this.#config?.brokers
    const brokers = configured === undefined ? [] : typeof configured === 'string' ? [configured] : [...configured]

    if (brokers.length === 0 || brokers.some(broker => broker.length === 0)) {
      throw new ErrKafkaMissingBrokers(
        'Set them on the feature: .install(Kafka(k => k.brokers("localhost:9092")))',
        'Or set "brokers" in the configuration block handed to k.config(...)',
      )
    }

    return resolveConfig(
      {
        brokers,
        clientId: this.#clientID ?? this.#config?.clientId,
        sasl: this.#sasl ?? this.#config?.sasl,
        tls: this.#tls ?? tlsFromConfig(this.#config?.tls),
        producer: this.#producer ?? this.#config?.producer,
        consumer: this.#consumer ?? this.#config?.consumer,
        client: this.#client ?? this.#config?.client,
        tlsServerName: this.#tlsServerName ?? this.#config?.tlsServerName,
        groupId: this.#groupID ?? this.#config?.groupId,
        ackMode: this.#ackMode ?? this.#config?.ackMode,
        drainTimeout: this.#drainTimeout ?? this.#config?.drainTimeout,
        fallbackMode: this.#fallbackMode ?? this.#config?.fallbackMode,
        fallbackDuration: this.#fallbackMode === undefined ? this.#config?.fallbackDuration : this.#fallbackDuration,
        retry: this.#retry ?? this.#config?.retry,
        topicProvisioning: this.#topicProvisioning ?? this.#config?.topicProvisioning,
        deadLetter:
          this.#deadLetter ?? (typeof this.#config?.deadLetter === 'boolean' ? this.#config.deadLetter : undefined),
        maxRecoveryFailures: this.#maxRecoveryFailures ?? this.#config?.maxRecoveryFailures,
        concurrency: this.#concurrency ?? this.#config?.concurrency,
        maxBuffered: this.#maxBuffered ?? this.#config?.maxBuffered,
        errorDetail: this.#errorDetail ?? this.#config?.errorDetail,
        lagInterval: this.#lagInterval ?? this.#config?.lagInterval,
        serializers: this.#serializers,
        deserializers: this.#deserializers,
        schemaRegistry: this.#schemaRegistry,
        retryStrategy: this.#retryStrategy,
        notRetryable: this.#notRetryable,
        retryable: this.#retryable,
        classifier: this.#classifier,
        recoverer: this.#recoverer,
        onFailure: this.#onFailure,
        disconnectGrace: this.#disconnectGrace,
        onSendError: this.#onSendError,
        wrap: this.#wrap,
      },
      { serializers: defaultSerializers, deserializers: defaultDeserializers },
    )
  }
}

// Resolved inside the runtime factory, at `init()`, so it reads the logger `.logger(...)` on the application settled on
// during `bootstrap()` rather than the one it started with.
function resolveLogger(logger: Logger | false | undefined, appLogger: Logger, name: string): Logger {
  if (logger === false) {
    return newNoopLogger()
  }

  return logger ?? appLogger.child({ name })
}
