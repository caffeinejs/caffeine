import {
  type BootstrapKit,
  FeatureBuilder,
  type FeatureConfigureKit,
  type FeatureConfigurer,
  kFeatureName,
  type StopKit,
} from '@caffeinejs/application'
import { HealthIndicator } from '@caffeinejs/application/health'
import { Logger, newNoopLogger } from '@caffeinejs/application/logger'
import { type Ctor, type InjectionToken, isValidKey, type NamedToken, reflect, Scopes, token } from '@caffeinejs/di'
import { type Duration, formatDuration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import {
  type DefaultJobOptions,
  FlowProducer,
  Queue,
  QueueEvents,
  QueueEventsProducer,
  type Telemetry,
  Worker,
} from 'bullmq'

import {
  type BullMQClasses,
  type BullMQConfig,
  type BullMQConnection,
  type ConnectionFlags,
  connectionFromConfig,
  type ConnectionSettings,
  type JobWrapper,
  type QueueSettings,
  type WorkerSettings,
} from './config.js'
import type { JobDefinitions, JobHandlers, QueueRef } from './contract.js'
import { ErrBullMQConfiguration } from './errors.js'
import { BullMQHealthIndicator } from './health.js'
import {
  BullMQRuntime,
  classSources,
  InstancePlan,
  type InstanceSettings,
  type WorkerRegistration,
} from './internal/index.js'
import { kJobScope } from './job_scope.js'
import { DEFAULT_INSTANCE, kProcessor, kQueueEvents, kRuntime } from './symbols.js'
import { IFlowProducer, IQueue, IQueueEvents, IQueueEventsProducer, IWorker } from './tokens.js'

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
  readonly #runtime: NamedToken<BullMQRuntime>
  readonly #queues = new Map<QueueRef, QueueSettings>()
  readonly #registrations: WorkerRegistration[] = []
  readonly #around: JobWrapper[] = []
  readonly #notRetryable: Ctor<Error>[] = []
  #config: Partial<BullMQConfig> = {}
  #connection?: BullMQConnection | InjectionToken<BullMQConnection>
  #flags: ConnectionFlags = {}
  #prefix?: string
  #telemetry?: Telemetry | InjectionToken<Telemetry>
  #classes: BullMQClasses = { Queue, Worker, QueueEvents, QueueEventsProducer, FlowProducer }
  #defaultJobOptions: DefaultJobOptions = {}
  #defaultWorkerOptions: WorkerSettings = {}
  #flowProducer: ConnectionSettings = {}
  #workers?: boolean
  #drainTimeout?: Duration
  #health: false | { flowProducer: boolean } = false
  #logger?: Logger | false

  constructor(name: string = DEFAULT_INSTANCE, configure?: FeatureConfigurer<never, C>) {
    super(configure)
    this.#name = name
    this.#runtime = token<BullMQRuntime>(Symbol(`@caffeinejs/bullmq:runtime:${name}`))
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
   * What every object of this instance without a connection of its own connects with. Required, from here or from
   * {@link config}, also when every object has its own: BullMQ would otherwise connect to `127.0.0.1`.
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

  /**
   * Traces and measures every queue, worker and flow producer of this instance: `otel()` from
   * `@caffeinejs/bullmq/otel`, another BullMQ `Telemetry`, or the container key of one. A key is resolved when the
   * container initializes, and the instance keeps what it resolves until it closes.
   */
  telemetry(telemetry: Telemetry): this
  telemetry<T extends Telemetry>(key: InjectionToken<T>): this
  telemetry(telemetry: Telemetry | InjectionToken<Telemetry>): this {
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

  /**
   * Worker options of every worker of this instance. A worker's own options win key by key. A queue's own connection
   * wins over the `connection` given here, so a worker stays on the server of its queue.
   */
  defaultWorkerOptions(options: WorkerSettings): this {
    this.#defaultWorkerOptions = options
    return this
  }

  /**
   * The connection of this instance's `FlowProducer`, the instance's own when left out. It never uses a queue's: when a
   * queue has a connection to another server, give the producer that one too, or its flows never reach the queue's worker.
   */
  flowProducer(options: ConnectionSettings): this {
    this.#flowProducer = options
    return this
  }

  /**
   * Serves a contract's queue on this instance: `IQueue(...)`, `IQueueEvents(...)` and `IQueueEventsProducer(...)`
   * become injectable, and the queue's processor and event classes run here. `settings.settings` reaches the queue's
   * worker too, which schedules every run of a job scheduler but the first.
   *
   * The queue's `connection` is also that of its worker, its events and its events producer unless they name one, and
   * never that of a flow producer.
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
   * Each call adds one, and the first is the outermost. A wrapper runs inside the job's scope.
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
   * `20 * Second`. Jobs are aborted sooner when the application's `shutdownTimeout` leaves less, keeping 2 seconds to
   * put them back.
   */
  drainTimeout(timeout: Duration): this {
    this.#drainTimeout = timeout
    return this
  }

  /**
   * Adds this instance to the application's readiness check: its workers, and the queues, flow producer and queue events
   * producers it has opened. Off by default. Queue events are not checked: a blocking read holds their connection.
   *
   * Readiness only, never liveness: restarting the process does not bring the store back.
   *
   * The flow producer's check reads `<prefix>::meta`, a key outside every queue. Pass `{ flowProducer: false }` when
   * the store's access rules deny it.
   */
  health(check: boolean | { flowProducer?: boolean } = true): this {
    this.#health = check === false ? false : { flowProducer: check === true || check.flowProducer !== false }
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

    const label = this[kFeatureName]
    const settings: InstanceSettings = {
      label,
      config,
      flags: this.#flags,
      prefix: this.#prefix ?? this.#config.prefix,
      classes: this.#classes,
      defaultJobOptions: this.#defaultJobOptions,
      defaultWorkerOptions: this.#defaultWorkerOptions,
      flowProducer: this.#flowProducer,
      queues: this.#queues,
      registrations: this.#registrations,
      around: this.#around,
      notRetryable: this.#notRetryable,
      startWorkers: this.#workers ?? this.#config.workers ?? true,
      drainTimeout,
    }
    const logger = this.#logger
    const kSettings = token<InstanceSettings>(Symbol(`@caffeinejs/bullmq:settings:${this.#name}`))
    const kLog = token<Logger>(Symbol(`@caffeinejs/bullmq:logger:${this.#name}`))
    const kPlan = token<InstancePlan>(Symbol(`@caffeinejs/bullmq:plan:${this.#name}`))

    // Every binding here names its scope: each is one per instance, whatever the container's default scope.
    container.bind(kSettings, t => t.toValue(settings).lifetime(Scopes.SINGLETON))
    let connectionKey: InjectionToken<BullMQConnection>
    // A connection is always an object; a key is a class or a branded string or symbol.
    if (isValidKey<BullMQConnection>(connection)) {
      connectionKey = connection
    } else {
      connectionKey = Symbol(`@caffeinejs/bullmq:connection:${this.#name}`) as NamedToken<BullMQConnection>
      container.bind(connectionKey, t => t.toValue(connection).lifetime(Scopes.SINGLETON))
    }
    // Resolved at `init()`, so it reads the logger `.logger(...)` on the application settled on during `bootstrap()`
    // rather than the one it started with.
    container.bind(kLog, t =>
      (logger === undefined
        ? t.toFunction(app => app.child({ name: label }), [Logger])
        : t.toValue(logger || newNoopLogger())
      ).lifetime(Scopes.SINGLETON),
    )
    const telemetry = this.#telemetry
    const plan = (settings: InstanceSettings, connection: BullMQConnection, resolved: Telemetry | undefined) =>
      new InstancePlan(
        settings,
        connection,
        resolved,
        classSources(container, kProcessor),
        classSources(container, kQueueEvents),
        key => container.wrap(key).get(),
      )
    // Listed after the dependencies `plan` reads, so that the container checks each key and builds an async client
    // before what needs it. `plan` ignores them: the plan looks a key up when it needs it.
    const queues = [...this.#queues.values()]
    const keys = [
      this.#defaultWorkerOptions.connection,
      this.#flowProducer.connection,
      ...queues.flatMap(q => [
        q.connection,
        q.worker?.connection,
        q.queueEvents?.connection,
        q.queueEventsProducer?.connection,
      ]),
      ...this.#registrations.map(({ settings }) => settings.connection),
    ].filter((given): given is InjectionToken<BullMQConnection> => isValidKey<BullMQConnection>(given))
    // A given key is an ordinary required dependency: nothing bound to it fails start-up. A value is passed as it is.
    if (isValidKey<Telemetry>(telemetry)) {
      container.bind(kPlan, t =>
        t.toFunction(plan, [kSettings, connectionKey, telemetry, ...keys]).lifetime(Scopes.SINGLETON),
      )
    } else {
      container.bind(kPlan, t =>
        t
          .toFunction(
            (settings, connection) => plan(settings, connection, telemetry),
            [kSettings, connectionKey, ...keys],
          )
          .lifetime(Scopes.SINGLETON),
      )
    }
    container.bind(this.#runtime, t =>
      t
        .toClass(BullMQRuntime, [kSettings, kPlan, kLog, kJobScope])
        .names(kRuntime)
        .lifetime(Scopes.SINGLETON)
        .preDestroy(runtime => runtime.stop()),
    )

    // Lazy, so an object nobody injects never opens a connection.
    for (const queue of this.#queues.keys()) {
      container.bind(IQueue(queue), t =>
        t
          .toFunction(runtime => runtime.createQueue(queue), [this.#runtime])
          .lifetime(Scopes.SINGLETON)
          .lazy()
          .preDestroy(bound => bound.close()),
      )
      container.bind(IWorker(queue), t =>
        t
          .toFunction(runtime => runtime.worker(queue), [this.#runtime])
          .lifetime(Scopes.SINGLETON)
          .lazy(),
      )
      container.bind(IQueueEvents(queue), t =>
        t
          .toFunction(runtime => runtime.createQueueEvents(queue), [this.#runtime])
          .lifetime(Scopes.SINGLETON)
          .lazy()
          .preDestroy(events => events.close()),
      )
      container.bind(IQueueEventsProducer(queue), t =>
        t
          .toFunction(runtime => runtime.createQueueEventsProducer(queue), [this.#runtime])
          .lifetime(Scopes.SINGLETON)
          .lazy()
          .preDestroy(producer => producer.close()),
      )
    }
    container.bind(IFlowProducer(this.#name), t =>
      t
        .toFunction(runtime => runtime.createFlowProducer(), [this.#runtime])
        .lifetime(Scopes.SINGLETON)
        .lazy()
        .preDestroy(producer => producer.close()),
    )

    const health = this.#health
    if (health) {
      container.bind(token<BullMQHealthIndicator>(Symbol(`@caffeinejs/bullmq:health:${this.#name}`)), t =>
        t
          .toFunction(
            (runtime, settings) => new BullMQHealthIndicator(runtime, settings, health),
            [this.#runtime, kSettings],
          )
          .lifetime(Scopes.SINGLETON)
          .extends(HealthIndicator),
      )
    }
  }

  // Every install checks every class, so one whose queue nobody registers fails start-up instead of staying idle.
  protected override bootstrap({ container }: BootstrapKit<C>): void {
    const runtimes = container.getMany(kRuntime)

    for (const label of [kProcessor, kQueueEvents]) {
      for (const { binding } of container.getBindingsByLabel(label)) {
        const type = binding.type!
        const { queue } = reflect.get<{ queue: QueueRef }>(type, label)!
        if (!runtimes.some(runtime => runtime.registers(queue))) {
          throw refused(
            `Cannot use "${type.name}": no BullMQ instance registers its queue "${queue.name}"`,
            'Register the contract the class names, with .queue(...)',
            'Or remove the class from the application',
          )
        }
      }
    }
  }

  protected override onRun({ container }: BootstrapKit<C>): Promise<void> {
    return container.get(this.#runtime).start()
  }

  protected override onStop({ container, timeLeft }: StopKit<C>): Promise<void> {
    return container.get(this.#runtime).stop(timeLeft)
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
