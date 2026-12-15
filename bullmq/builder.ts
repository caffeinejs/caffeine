import {
  type BootstrapKit,
  FeatureBuilder,
  type FeatureConfigureKit,
  type FeatureConfigurer,
  kFeatureName,
} from '@caffeinejs/application'
import { HealthIndicator } from '@caffeinejs/application/health'
import { type Logger, logToken, newNoopLogger } from '@caffeinejs/application/logger'
import { $i, type ContainerOps, type Ctor, type InjectionToken, isValidKey, Scopes, token } from '@caffeinejs/di'
import { type Duration, formatDuration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import { type DefaultJobOptions, FlowProducer, Queue, QueueEvents, type Telemetry, Worker } from 'bullmq'

import {
  type BullMQClasses,
  type BullMQConfig,
  type BullMQConnection,
  type ConnectionFlags,
  connectionFromConfig,
  type JobWrapper,
  type QueueSettings,
  type WorkerSettings,
} from './config.js'
import type { JobDefinitions, JobHandlers, QueueRef } from './contract.js'
import { ErrBullMQConfiguration } from './errors.js'
import { BullMQHealthIndicator } from './health.js'
import {
  BullMQRuntime,
  planQueueEvents,
  planWorkers,
  queuesOfClasses,
  type WorkerRegistration,
} from './internal/index.js'
import { DEFAULT_INSTANCE, kRuntime } from './symbols.js'
import { $flowProducer, $queue, $worker } from './tokens.js'

const DEFAULT_DRAIN_TIMEOUT: Duration = 20 * Second

/**
 * Configures one BullMQ instance: its connection, the queues it serves and how their jobs run. Options of BullMQ's own
 * keep BullMQ's names and units.
 *
 * A fluent method is the last word: the block {@link config} is handed fills in only what the fluent methods leave
 * unset.
 */
export class BullMQBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly #name: string
  readonly #queues = new Map<QueueRef, QueueSettings>()
  readonly #registrations: WorkerRegistration[] = []
  readonly #around: JobWrapper[] = []
  readonly #notRetryable: Ctor<Error>[] = []
  #config: Partial<BullMQConfig> = {}
  #connection?: BullMQConnection | InjectionToken<BullMQConnection>
  #flags: ConnectionFlags = {}
  #prefix?: string
  #telemetry?: Telemetry
  #classes: BullMQClasses = { Queue, Worker, QueueEvents, FlowProducer }
  #defaultJobOptions: DefaultJobOptions = {}
  #defaultWorkerOptions: WorkerSettings = {}
  #workers?: boolean
  #drainTimeout?: Duration
  #health = false
  #logger?: Logger | false

  constructor(name: string = DEFAULT_INSTANCE, configure?: FeatureConfigurer<never, C>) {
    super(configure)
    this.#name = name
  }

  get [kFeatureName](): string {
    return this.#name === DEFAULT_INSTANCE ? 'bullmq' : `bullmq:${this.#name}`
  }

  /**
   * Reads the settings from a node of the configuration tree, e.g. `config.app.bullmq`, or from an object written in
   * code. Fills in what the fluent methods leave unset.
   */
  config(config: Partial<BullMQConfig>): this {
    this.#config = config
    return this
  }

  /**
   * What every object of this instance connects with. Required, from here or from {@link config}: BullMQ would
   * otherwise connect to `127.0.0.1`.
   *
   * Pass BullMQ's connection options, a client, or the container key of one. A client stays yours to close, and BullMQ
   * takes an ioredis one for a worker only with `maxRetriesPerRequest: null`. Write a connection string as `{ url }`,
   * or as `{ connectionString }` for Postgres.
   */
  connection(options: BullMQConnection, flags?: ConnectionFlags): this
  connection<T extends BullMQConnection>(key: InjectionToken<T>, flags?: ConnectionFlags): this
  connection(connection: BullMQConnection | InjectionToken<BullMQConnection>, flags: ConnectionFlags = {}): this {
    this.#connection = connection
    this.#flags = flags
    return this
  }

  /**
   * BullMQ's key prefix, `bull` by default: one per environment keeps the queues of environments that share a Redis
   * server apart. The Postgres backend ignores it: give each environment its own `schema` there.
   */
  prefix(prefix: string): this {
    this.#prefix = prefix
    return this
  }

  /** Traces and measures every object of this instance, e.g. `new BullMQOtel('api')` from `bullmq-otel`. */
  telemetry(telemetry: Telemetry): this {
    this.#telemetry = telemetry
    return this
  }

  /** The BullMQ classes to construct, for another store: `b.backend(withBackend(createPostgresBackend))`. */
  backend(classes: BullMQClasses): this {
    this.#classes = classes
    return this
  }

  /**
   * Job options of every queue of this instance. A queue's own `defaultJobOptions` win key by key. BullMQ runs a job
   * once unless `attempts` says otherwise.
   */
  defaultJobOptions(options: DefaultJobOptions): this {
    this.#defaultJobOptions = options
    return this
  }

  /** Worker options of every worker of this instance. A worker's own options win key by key. */
  defaultWorkerOptions(options: WorkerSettings): this {
    this.#defaultWorkerOptions = options
    return this
  }

  /**
   * Serves a contract's queue on this instance: `$queue(...)` becomes injectable, and the queue's processor and event
   * classes run here. `settings.settings` reaches the queue's worker too, which schedules every run of a job
   * scheduler but the first.
   */
  queue(queue: QueueRef, settings: QueueSettings = {}): this {
    const same = [...this.#queues.keys()].some(({ name }) => name === queue.name)
    if (same) {
      throw refused(
        `Cannot register queue "${queue.name}" on "${this[kFeatureName]}": it already has a queue of that name`,
        'Register each queue once, with all of its settings in one call',
        'Or give the second contract a name of its own',
      )
    }
    this.#queues.set(queue, settings)
    return this
  }

  /**
   * Processes a queue without a class: with one function per job, or with a file BullMQ runs in a process or a thread
   * of its own.
   *
   * BullMQ runs a file by itself, so a file gets no schema check, no {@link around}, no {@link notRetryable} and no
   * abort when the application stops.
   */
  worker<S extends JobDefinitions>(queue: QueueRef<S>, handlers: JobHandlers<S>, options?: WorkerSettings): this
  worker(queue: QueueRef, file: string | URL, options?: WorkerSettings): this
  worker(queue: QueueRef, work: JobHandlers<any> | string | URL, options: WorkerSettings = {}): this {
    this.#registrations.push({
      queue,
      settings: options,
      work:
        typeof work === 'string' || work instanceof URL
          ? { kind: 'file', file: work }
          : { kind: 'functions', handlers: new Map(Object.entries(work)) },
    })
    return this
  }

  /**
   * Wraps every job of this instance, its schema check and error methods included: for logging, metrics or a context.
   * Each call adds one, and the first is the outermost.
   *
   * @example
   * ```ts
   * b.around(next => (job, token, signal) => tenants.run(job.data.tenantID, () => next(job, token, signal)))
   * ```
   */
  around(wrap: JobWrapper): this {
    this.#around.push(wrap)
    return this
  }

  /** Errors that fail a job for good, whatever attempts it has left. Each call adds to the others. */
  notRetryable(...errors: Ctor<Error>[]): this {
    this.#notRetryable.push(...errors)
    return this
  }

  /**
   * `false` starts no worker in this process, such as an API that only adds jobs. `@QueueEventsHandler` classes still
   * listen. Default `true`.
   */
  workers(enabled: boolean): this {
    this.#workers = enabled
    return this
  }

  /**
   * How long stopping waits for running jobs before it aborts them, which puts them back in their queue. Default
   * `20 * Second`. Stopping can take 2 seconds more: keep both inside the application's `shutdownTimeout`.
   */
  drainTimeout(timeout: Duration): this {
    this.#drainTimeout = timeout
    return this
  }

  /**
   * Adds this instance's workers to the application's readiness check. Off by default.
   *
   * Readiness only, never liveness: restarting the process does not bring the store back.
   */
  health(enabled: boolean = true): this {
    this.#health = enabled
    return this
  }

  /**
   * The logger this instance writes its own records to, or `false` to write none. A given logger is used as it is.
   *
   * Left unset, it is the application logger's child named `bullmq`, or `bullmq:<name>` for a named instance.
   */
  logger(logger: Logger | false): this {
    this.#logger = logger
    return this
  }

  protected override configure({ container, config }: FeatureConfigureKit<C>): void {
    const connection = this.#connection ?? connectionFromConfig(this.#config.connection)
    if (connection === undefined) {
      throw refused(
        `Cannot install "${this[kFeatureName]}" without a connection`,
        'Pass one, for example .connection({ host: "localhost" })',
        'Or set "connection.url" or "connection.host" in the configuration block handed to .config(...)',
      )
    }

    const drainTimeout = this.#resolveDrainTimeout()

    for (const { queue } of this.#registrations) {
      if (!this.#queues.has(queue)) {
        throw refused(
          `Cannot process queue "${queue.name}" on "${this[kFeatureName]}": the queue is not registered there`,
          'Register the contract next to its worker, with .queue(...)',
        )
      }
    }

    const key = token<BullMQRuntime>(Symbol(`@caffeinejs/bullmq:runtime:${this.#name}`))

    // Every binding here names its scope: each is one per instance, whatever the container's default scope.
    container.bind(key, t =>
      t
        .toFactory(({ container: ops }) => {
          const queues = new Set(this.#queues.keys())

          return new BullMQRuntime({
            name: this.#name,
            connection: resolveConnection(connection, ops, this[kFeatureName]),
            flags: this.#flags,
            prefix: this.#prefix ?? this.#config.prefix,
            telemetry: this.#telemetry,
            classes: this.#classes,
            defaultJobOptions: this.#defaultJobOptions,
            defaultWorkerOptions: this.#defaultWorkerOptions,
            queues: this.#queues,
            workers: planWorkers(ops, queues, this.#registrations, config),
            queueEvents: planQueueEvents(ops, queues),
            around: this.#around,
            notRetryable: this.#notRetryable,
            startWorkers: this.#workers ?? this.#config.workers ?? true,
            drainTimeout,
            log: resolveLogger(this.#logger, ops, this[kFeatureName]),
          })
        })
        .names(kRuntime)
        .lifetime(Scopes.SINGLETON)
        .preDestroy(runtime => runtime.stop()),
    )

    // Lazy, so an object nobody injects never opens a connection.
    for (const queue of this.#queues.keys()) {
      container.bind($queue(queue), t =>
        t
          .toFunction(runtime => runtime.createQueue(queue) as never, [key])
          .lifetime(Scopes.SINGLETON)
          .lazy()
          .preDestroy(bound => bound.close()),
      )
      container.bind($worker(queue), t =>
        t
          .toFunction(runtime => runtime.worker(queue), [key])
          .lifetime(Scopes.SINGLETON)
          .lazy(),
      )
    }
    container.bind($flowProducer(this.#name), t =>
      t
        .toFunction(runtime => runtime.createFlowProducer(), [key])
        .lifetime(Scopes.SINGLETON)
        .lazy()
        .preDestroy(producer => producer.close()),
    )

    if (this.#health) {
      container.bind(token<BullMQHealthIndicator>(Symbol(`@caffeinejs/bullmq:health:${this.#name}`)), t =>
        t
          .toClass(BullMQHealthIndicator, [key, $i.just(this[kFeatureName])])
          .lifetime(Scopes.SINGLETON)
          .extends(HealthIndicator),
      )
    }
  }

  // Every install checks every class, so one whose queue nobody registers fails start-up instead of staying idle.
  protected override bootstrap({ container }: BootstrapKit<C>): void {
    const runtimes = container.getMany(kRuntime)

    for (const { owner, queue } of queuesOfClasses(container)) {
      if (!runtimes.some(runtime => runtime.registers(queue))) {
        throw refused(
          `Cannot use "${owner}": no BullMQ instance registers its queue "${queue.name}"`,
          'Register the contract the class names, with .queue(...)',
          'Or remove the class from the application',
        )
      }
    }
  }

  protected override onRun({ container }: BootstrapKit<C>): Promise<void> {
    return this.#runtimeOf(container).start()
  }

  protected override onStop({ container }: BootstrapKit<C>): Promise<void> {
    return this.#runtimeOf(container).stop()
  }

  #runtimeOf(container: ContainerOps): BullMQRuntime {
    return container.getMany(kRuntime).find(({ name }) => name === this.#name)!
  }

  #resolveDrainTimeout(): Duration {
    const timeout = this.#drainTimeout ?? this.#config.drainTimeout ?? DEFAULT_DRAIN_TIMEOUT
    if (!(timeout > 0 && timeout <= MAX_TIMER_DELAY)) {
      throw refused(
        `Cannot install "${this[kFeatureName]}": drain timeout "${timeout}ms" is not between 1ms and "${formatDuration(MAX_TIMER_DELAY)}"`,
        'Pass a positive duration, for example .drainTimeout(20 * Second)',
      )
    }

    return timeout
  }
}

function refused(message: string, ...solutions: string[]): ErrBullMQConfiguration {
  return new ErrBullMQConfiguration(
    errMessage(message)
      .solutions(...solutions)
      .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
      .build(),
  )
}

// Resolved inside the runtime factory, at `init()`, so it reads the logger `.logger(...)` on the application settled on
// during `bootstrap()` rather than the one it started with.
function resolveLogger(logger: Logger | false | undefined, container: ContainerOps, name: string): Logger {
  if (logger === false) {
    return newNoopLogger()
  }

  return logger ?? container.get(logToken()).child({ name })
}

function resolveConnection(
  value: BullMQConnection | InjectionToken<BullMQConnection>,
  container: ContainerOps,
  name: string,
): BullMQConnection {
  // A connection is always an object; every valid key is a class, a `DeferredCtor`, or a branded string or symbol.
  if (!isValidKey<BullMQConnection>(value)) {
    return value
  }

  const resolved = container.getOptional(value)
  if (resolved === undefined) {
    throw refused(
      `Cannot install "${name}": no binding registered for the given connection key`,
      'Bind the client under that key',
      'Or pass the connection itself, for example .connection({ url: "redis://localhost" })',
    )
  }

  return resolved
}
