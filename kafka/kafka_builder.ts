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
import type { KafkaHeaderMapper } from './header_mapper.js'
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

/** Configures one Kafka instance. A setting made with these methods wins over the block handed to {@link config}. */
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
  #headerMapper?: KafkaHeaderMapper<any>
  #schemaRegistry?: ConfluentSchemaRegistry<any, any, any, any>
  #schemaRegistryKeys?: boolean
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
   * Reads the settings from a node of the configuration tree, such as `config.app.kafka`. A setting made on this
   * builder wins over it.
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
   * SASL credentials, or a token, for every client of the instance. `PLAIN` and `OAUTHBEARER` send the secret as it is:
   * without {@link tls}, anyone on the network path can read it.
   */
  sasl(options: KafkaSASLOptions): this {
    this.#sasl = options
    return this
  }

  /**
   * TLS for every client of the instance: `true` for the system's CAs, `false` for none, or Node's options and PEM
   * files. `rejectUnauthorized: false` turns certificate checks off, so anyone on the network path can pose as a
   * broker.
   */
  tls(options: boolean | KafkaTLSOptions): this {
    this.#tls = options
    return this
  }

  /**
   * The server name sent to a broker over TLS and checked against its certificate, in place of the broker's host name.
   * `false` sends none.
   */
  tlsServerName(name: string | boolean): this {
    this.#tlsServerName = name
    return this
  }

  /**
   * Settings of the instance's producer. They replace the whole `producer` of the {@link config} block: spread it to
   * keep it.
   */
  producer(options: KafkaProducerConfig): this {
    this.#producer = options
    return this
  }

  /**
   * Settings of every consumer of the instance. They replace the whole `consumer` of the {@link config} block: spread
   * it to keep it.
   *
   * @example
   * ```ts
   * Kafka((k, { config }) =>
   *   k.config(config.kafka).consumer({ ...config.kafka.consumer, partitionAssigner: roundRobinAssigner }),
   * )
   * ```
   */
  consumer(options: KafkaConsumerOptions): this {
    this.#consumer = options
    return this
  }

  /**
   * Settings of every client of the instance. They replace the whole `client` of the {@link config} block: spread it to
   * keep it.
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
   * Maps the headers of every record the application sends and of every record a listener gets. Unset, a header is sent
   * as text or bytes, and read as bytes.
   */
  headerMapper<HeaderValue>(mapper: KafkaHeaderMapper<HeaderValue>): this {
    this.#headerMapper = mapper
    return this
  }

  /**
   * Writes keys and values with the schemas of a Confluent-compatible registry, named by id in `metadata.schemas`.
   * Listeners then read values with their schema, and keys too with `keys`, and refuse one without a schema unless they
   * set their own deserializer.
   *
   * @throws ErrKafkaSchemaRegistryConflict at start, when `serializers` or `deserializers` also sets `value`, or
   *   `deserializers` sets `key` and `keys` is on.
   *
   * @example
   * ```ts
   * k.schemaRegistry(new ConfluentSchemaRegistry({ url: 'http://localhost:8081' }), { keys: true })
   *
   * producer.sendMessage({ topic: 'orders', key, value: order, metadata: { schemas: { key: 7, value: 42 } } })
   * ```
   */
  schemaRegistry(registry: ConfluentSchemaRegistry<any, any, any, any>, options: { keys?: boolean } = {}): this {
    this.#schemaRegistry = registry
    this.#schemaRegistryKeys = options.keys
    return this
  }

  /** When a consumer commits a record. `auto` can commit records before they are handled, and so lose them. */
  ackMode(mode: KafkaAckMode): this {
    this.#ackMode = mode
    return this
  }

  /**
   * Where a consumer group starts a partition that has no valid committed offset. `latest` skips the records already
   * there.
   */
  fallbackMode(mode: Exclude<KafkaFallbackMode, 'duration'>): this
  /**
   * Starts a partition that has no valid committed offset at its first record not older than `duration`, or at its end
   * when there is none.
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

  /** How long a stop waits for running records and their commits before it closes the consumers. */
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
   * Publishes a record that ran out of retries, or was refused before the listener ran, to `${topic}-${groupID}.DLT` or
   * the topic you name. Create the topic yourself unless {@link retryTopics} declares it: while it is missing, the
   * publish fails.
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
   * Takes a record that ran out of retries, or was refused before the listener ran, instead of the dead-letter topic.
   * When it rejects under `record` or `manual`, the record stays uncommitted, until `maxRecoveryFailures`.
   */
  recoverer(recoverer: KafkaRecoverer): this {
    this.#recoverer = recoverer
    return this
  }

  /** How many times recovery of one record may fail before the record is skipped, and so lost. */
  maxRecoveryFailures(count: number): this {
    this.#maxRecoveryFailures = count
    return this
  }

  /**
   * How many records of one partition are handled at once. Above 1, records with different keys can overtake each
   * other.
   */
  concurrency(concurrency: number): this {
    this.#concurrency = concurrency
    return this
  }

  /** How many records a consumer may hold ahead of its commits before it stops reading. */
  maxBuffered(maxBuffered: number): this {
    this.#maxBuffered = maxBuffered
    return this
  }

  /** How much of a failure's error this instance's log lines keep. An error's message can quote a record. */
  errorDetail(detail: KafkaErrorDetail): this {
    this.#errorDetail = detail
    return this
  }

  /**
   * How often each main consumer reports its lag, as the `consumer:lag` event and to `observeLag` of
   * `@caffeinejs/kafka/otel`.
   */
  lagInterval(interval: Duration): this {
    this.#lagInterval = interval
    return this
  }

  /**
   * The logger this instance writes to, or `false` for none. Defaults to the application logger's child named `kafka`,
   * or `kafka:<name>` for a named instance.
   */
  logger(logger: Logger | false): this {
    this.#logger = logger
    return this
  }

  /**
   * Observes every failure of a record or a batch, with the original error, for logs and metrics. It cannot change the
   * outcome, and what it throws is ignored.
   */
  onFailure(handler: (failure: KafkaFailure) => void): this {
    this.#onFailure = handler
    return this
  }

  /**
   * Observes every send that fails with {@link ErrKafkaSend}, for logs and metrics; retry and dead-letter forwards do
   * not reach it. It cannot change the outcome, and what it throws is ignored.
   */
  onSendError(handler: (error: ErrKafkaSend) => void): this {
    this.#onSendError = handler
    return this
  }

  /**
   * Runs each delivery inside a context, such as an `AsyncLocalStorage`: enter it, call `fn` at once and return its
   * result. For a batch, `event.record` is only the first record: a tenant read from it may be wrong for the others.
   *
   * @example
   * ```ts
   * const origin = new AsyncLocalStorage<string>()
   * k.wrap((event, fn) => origin.run(`${event.topic}/${event.partition}`, fn))
   * ```
   */
  wrap(wrapper: <T>(event: KafkaRecordEvent, fn: () => T) => T): this {
    this.#wrap = wrapper
    return this
  }

  /** Adds this instance's consumers to the application's readiness check. Off by default. */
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
   * The settings made on the builder, over the configured ones.
   *
   * @throws ErrKafkaMissingBrokers when neither side names a broker.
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
        headerMapper: this.#headerMapper,
        schemaRegistry: this.#schemaRegistry,
        schemaRegistryKeys: this.#schemaRegistryKeys,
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
