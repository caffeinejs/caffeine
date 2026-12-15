import type { Logger } from '@caffeinejs/application/logger'
import type { Ctor } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import type {
  DefaultJobOptions,
  FlowProducer,
  FlowProducerOptions,
  Queue,
  QueueEvents,
  QueueEventsOptions,
  QueueOptions,
  Telemetry,
  Worker,
  WorkerOptions,
} from 'bullmq'

import {
  type BullMQClasses,
  type BullMQConnection,
  type ConnectionFlags,
  definedOnly,
  type JobWrapper,
  type QueueSettings,
  type WorkerSettings,
} from '../config.js'
import type { QueueRef } from '../contract.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { settledWithin, subscribe, type Subscription } from './events.js'
import type { QueueEventsPlan, WorkerPlan } from './plan.js'
import { WorkerHost } from './worker_host.js'

export interface RuntimeOptions {
  readonly name: string
  readonly connection: BullMQConnection
  readonly flags: ConnectionFlags
  readonly prefix?: string
  readonly telemetry?: Telemetry
  readonly classes: BullMQClasses
  readonly defaultJobOptions: DefaultJobOptions
  readonly defaultWorkerOptions: WorkerSettings
  readonly queues: ReadonlyMap<QueueRef, QueueSettings>
  readonly workers: ReadonlyMap<QueueRef, WorkerPlan>
  readonly queueEvents: ReadonlyMap<QueueRef, readonly QueueEventsPlan[]>
  readonly around: readonly JobWrapper[]
  readonly notRetryable: readonly Ctor<Error>[]
  readonly startWorkers: boolean
  readonly drainTimeout: Duration
  readonly log: Logger
}

interface Listener {
  readonly queue: QueueRef
  readonly events: QueueEvents
  readonly subscription: Subscription
  stopped?: Promise<void>
}

/** One BullMQ instance: creates its objects, starts what takes in work, and stops it. */
export class BullMQRuntime {
  readonly name: string
  readonly #options: RuntimeOptions
  readonly #hosts = new Map<QueueRef, WorkerHost>()
  readonly #listeners: Listener[] = []

  constructor(options: RuntimeOptions) {
    this.name = options.name
    this.#options = options
  }

  registers(queue: QueueRef): boolean {
    return this.#options.queues.has(queue)
  }

  startedWorkers(): readonly Worker[] {
    return [...this.#hosts.values()].filter(({ started }) => started).map(({ worker }) => worker)
  }

  /** A new queue each time. The container keeps it, and closes it. */
  createQueue(ref: QueueRef): Queue {
    const { classes, log } = this.#options
    const queue = new classes.Queue(ref.name, this.#queueOptions(ref)) as Queue
    queue.on('error', err => log.error({ err, queue: ref.name }, 'A BullMQ queue reported an error'))

    return queue
  }

  /** A new flow producer each time. The container keeps it, and closes it. */
  createFlowProducer(): FlowProducer {
    const { classes, log } = this.#options
    const options: FlowProducerOptions = this.#baseOptions({})
    const producer = new classes.FlowProducer(options) as FlowProducer
    producer.on('error', err => log.error({ err }, 'The BullMQ flow producer reported an error'))

    return producer
  }

  /** The queue's only worker, created on first use: {@link start} runs it and {@link stop} closes it. */
  worker(ref: QueueRef): Worker {
    return this.#host(ref).worker
  }

  /** Starts taking in work. It does not wait for the connection: BullMQ keeps trying until the server answers. */
  async start(): Promise<void> {
    const { workers, queueEvents, startWorkers } = this.#options

    try {
      // Everything is created before anything starts, so a wrong option on one queue takes no job from another.
      const hosts = [...workers.values()]
        .filter(plan => startWorkers && this.#mergedSettings(plan).autorun !== false)
        .map(plan => this.#host(plan.queue))
      const listeners = [...queueEvents].map(([queue, plans]) => this.#listen(queue, plans))

      hosts.forEach(host => host.start())
      listeners.forEach(listener => this.#run(listener))
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  /** Stops every worker and event listener created so far, at once. The container closes the queues after it. */
  async stop(): Promise<void> {
    await Promise.all([
      ...[...this.#hosts.values()].map(host => host.stop()),
      ...this.#listeners.map(listener => (listener.stopped ??= this.#close(listener))),
    ])
  }

  #host(queue: QueueRef): WorkerHost {
    let host = this.#hosts.get(queue)
    if (host === undefined) {
      const { workers, classes, around, notRetryable, drainTimeout, log } = this.#options
      const plan = workers.get(queue)
      if (plan === undefined) {
        throw new ErrBullMQConfiguration(
          errMessage(`Cannot get the worker of queue "${queue.name}": nothing processes the queue`)
            .solutions(
              'Declare a class with @QueueProcessor for it',
              'Or pass its handlers to b.worker(...) where the queue is registered',
            )
            .reference('@caffeinejs/bullmq', ErrBullMQConfiguration)
            .build(),
        )
      }

      host = new WorkerHost({
        plan,
        create: processor => new classes.Worker(queue.name, processor, this.#workerOptions(plan)) as Worker,
        around,
        notRetryable,
        drainTimeout,
        log,
      })
      this.#hosts.set(queue, host)
    }

    return host
  }

  #listen(queue: QueueRef, plans: readonly QueueEventsPlan[]): Listener {
    const { classes, queues, log } = this.#options
    const { telemetry: _, ...base } = this.#baseOptions(queues.get(queue)?.queueEvents)
    const options: QueueEventsOptions = { ...base, autorun: false }
    const events = new classes.QueueEvents(queue.name, options) as QueueEvents
    const listener = { queue, events, subscription: subscribe(events, plans, log) }
    this.#listeners.push(listener)

    return listener
  }

  #run({ queue, events }: Listener): void {
    // Resolves only once the listener closes, so nothing waits for it.
    events
      .run()
      .catch((err: unknown) => this.#options.log.error({ err, queue: queue.name }, 'BullMQ queue events stopped'))
  }

  async #close({ queue, events, subscription }: Listener): Promise<void> {
    const { drainTimeout, log } = this.#options
    const closed = events
      .close()
      .catch((err: unknown) => log.error({ err, queue: queue.name }, 'Cannot close the BullMQ queue events'))
      .then(() => subscription.settled())

    if (!(await settledWithin(closed, drainTimeout))) {
      log.warn({ queue: queue.name, drainTimeoutMs: drainTimeout }, 'Cannot close the BullMQ queue events in time')
    }
  }

  // The connection's flags come first, so a queue or a worker may set its own. What the instance decides comes last.
  #baseOptions<T extends object>(own: T | undefined) {
    const { connection, flags, prefix, telemetry } = this.#options

    return {
      ...definedOnly(flags),
      ...definedOnly(own),
      connection: connection as QueueOptions['connection'],
      ...definedOnly({ prefix, telemetry }),
    }
  }

  #queueOptions(ref: QueueRef): QueueOptions {
    const { queueEvents: _, defaultJobOptions, ...own } = this.#options.queues.get(ref)!

    return {
      ...this.#baseOptions(own),
      defaultJobOptions: { ...definedOnly(this.#options.defaultJobOptions), ...definedOnly(defaultJobOptions) },
    }
  }

  #workerOptions(plan: WorkerPlan): WorkerOptions {
    return { ...this.#baseOptions(this.#mergedSettings(plan)), autorun: false }
  }

  #mergedSettings({ queue, settings }: WorkerPlan): WorkerSettings {
    const { defaultWorkerOptions, queues } = this.#options

    return {
      ...definedOnly(defaultWorkerOptions),
      ...definedOnly(settings),
      // A worker schedules the next run of a job scheduler itself, with its own `repeatStrategy`: the queue's must
      // reach it, or the first run follows one schedule and the rest another.
      settings: {
        ...definedOnly(defaultWorkerOptions.settings),
        ...definedOnly(queues.get(queue)?.settings),
        ...definedOnly(settings.settings),
      },
    }
  }
}
