import type { Logger } from '@caffeinejs/application/logger'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import type {
  DefaultJobOptions,
  FlowJob,
  FlowJobNode,
  FlowOpts,
  FlowProducer,
  Queue,
  QueueEvents,
  QueueEventsProducer,
  Worker,
} from 'bullmq'

import { type BullMQClasses, disablesOfflineQueue, type JobWrapper } from '../config.js'
import type { QueueRef } from '../contract.js'
import { ErrBullMQConfiguration } from '../errors.js'
import type { BullMQJobScope } from '../job_scope.js'
import { settledWithin, subscribe, type Subscription } from './events.js'
import type { InstancePlan, InstanceSettings, QueueEventsPlan } from './plan.js'
import { WorkerHost } from './worker_host.js'

interface Listener {
  readonly queue: QueueRef
  readonly events: QueueEvents
  readonly subscription: Subscription
  stopped?: Promise<void>
}

/** One BullMQ instance: creates its objects, starts what takes in work, and stops it. */
export class BullMQRuntime {
  readonly #settings: InstanceSettings
  readonly #plan: InstancePlan
  readonly #log: Logger
  readonly #scoped: JobWrapper
  readonly #hosts = new Map<QueueRef, WorkerHost>()
  readonly #listeners: Listener[] = []
  readonly #queues: Queue[] = []
  readonly #flowProducers: FlowProducer[] = []
  readonly #producers: QueueEventsProducer[] = []

  constructor(settings: InstanceSettings, plan: InstancePlan, log: Logger, scope: Pick<BullMQJobScope, 'run'>) {
    this.#settings = settings
    this.#plan = plan
    this.#log = log
    this.#scoped = next => (job, token, signal) => scope.run(job, log, () => next(job, token, signal))
  }

  registers(queue: QueueRef): boolean {
    return this.#plan.queues.has(queue)
  }

  startedWorkers(): readonly Worker[] {
    return [...this.#hosts.values()].filter(({ started }) => started).map(({ worker }) => worker)
  }

  /** Every queue this instance created, so far. */
  queues(): readonly Queue[] {
    return [...this.#queues]
  }

  /** Every flow producer this instance created, so far. */
  flowProducers(): readonly FlowProducer[] {
    return [...this.#flowProducers]
  }

  /** Every queue events producer this instance created, so far. */
  queueEventsProducers(): readonly QueueEventsProducer[] {
    return [...this.#producers]
  }

  /** A new queue each time. The container keeps it, and closes it. */
  createQueue(ref: QueueRef): Queue {
    const queue = new this.#settings.classes.Queue(ref.name, this.#plan.queueOptions(ref)) as Queue
    queue.on('error', err => this.#log.error({ err, queue: ref.name }, 'A BullMQ queue reported an error'))
    this.#queues.push(queue)

    return queue
  }

  /** A new queue events object each time, running at once. The container keeps it, and closes it. */
  createQueueEvents(ref: QueueRef): QueueEvents {
    const events = new this.#settings.classes.QueueEvents(ref.name, this.#plan.eventsOptions(ref)) as QueueEvents
    events.on('error', err => this.#log.error({ err, queue: ref.name }, 'BullMQ queue events reported an error'))
    this.#run(ref, events)

    return events
  }

  /** A new queue events producer each time. The container keeps it, and closes it. */
  createQueueEventsProducer(ref: QueueRef): QueueEventsProducer {
    const producer = new this.#settings.classes.QueueEventsProducer(
      ref.name,
      this.#plan.producerOptions(ref),
    ) as QueueEventsProducer
    producer.on('error', err =>
      this.#log.error({ err, queue: ref.name }, 'A BullMQ queue events producer reported an error'),
    )
    this.#producers.push(producer)

    return producer
  }

  /**
   * A new flow producer each time, which gives each node of a queue of this instance the queue's job options. The
   * container keeps it, and closes it.
   */
  createFlowProducer(): FlowProducer {
    const defaults = new Map(
      [...this.#plan.queues.keys()]
        .map(ref => [ref.name, this.#plan.queueOptions(ref).defaultJobOptions!] as const)
        .filter(([, options]) => Object.keys(options).length > 0),
    )
    const Producer = withJobDefaults(this.#settings.classes.FlowProducer, defaults)
    const producer = new Producer(this.#plan.flowProducerOptions()) as FlowProducer
    producer.on('error', err => this.#log.error({ err }, 'The BullMQ flow producer reported an error'))
    this.#flowProducers.push(producer)

    return producer
  }

  /** The queue's only worker, created on first use: {@link start} runs it and {@link stop} closes it. */
  worker(ref: QueueRef): Worker {
    return this.#host(ref).worker
  }

  /** Starts taking in work. It does not wait for the connection: BullMQ keeps trying until the server answers. */
  async start(): Promise<void> {
    const queues = [...this.#plan.queues.values()]

    try {
      // Everything is created before anything starts, so a wrong option on one queue takes no job from another.
      const hosts = queues
        .filter(
          ({ worker }) => this.#settings.startWorkers && worker !== undefined && worker.settings.autorun !== false,
        )
        .map(({ ref }) => this.#host(ref))
      const listeners = queues.flatMap(({ listeners }) => listeners).map(plan => this.#listen(plan))

      hosts.forEach(host => host.start())
      listeners.forEach(listener => this.#run(listener.queue, listener.events))
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  /**
   * Stops every worker, then every event listener, so the listeners still report what the workers finish. The container
   * closes the queues after it.
   *
   * `timeLeft` is what the application has left to close, `Infinity` when it has no limit: workers abort their jobs in
   * time to put them back, and no listener waits past it.
   */
  async stop(timeLeft: Duration = Infinity): Promise<void> {
    const deadline = performance.now() + timeLeft
    await Promise.all([...this.#hosts.values()].map(host => host.stop(timeLeft)))
    await Promise.all(
      this.#listeners.map(
        listener =>
          (listener.stopped ??= this.#close(
            listener,
            Math.min(this.#settings.drainTimeout, Math.max(0, deadline - performance.now())),
          )),
      ),
    )
  }

  #host(queue: QueueRef): WorkerHost {
    let host = this.#hosts.get(queue)
    if (host === undefined) {
      const { classes, around, notRetryable, drainTimeout } = this.#settings
      const plan = this.#plan.queues.get(queue)?.worker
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

      // Before the host exists, so a key nothing is bound to fails here and leaves no half-built worker behind.
      const options = this.#plan.workerOptions(queue)
      if (disablesOfflineQueue(options.connection)) {
        this.#log.warn(
          { queue: queue.name, processor: plan.owner },
          'A BullMQ worker connects with "enableOfflineQueue: false", which can freeze the process when the connection drops: give it another connection with b.queue(..., { worker: { connection } }) or in its own options',
        )
      }

      host = new WorkerHost({
        plan,
        create: processor => new classes.Worker(queue.name, processor, options) as Worker,
        // Outermost, so the wrappers the builder was given run inside the job's scope.
        around: [this.#scoped, ...around],
        notRetryable,
        drainTimeout,
        log: this.#log,
      })
      this.#hosts.set(queue, host)
    }

    return host
  }

  #listen(plan: QueueEventsPlan): Listener {
    const { queue, settings } = plan
    const events = new this.#settings.classes.QueueEvents(
      queue.name,
      this.#plan.eventsOptions(queue, settings),
    ) as QueueEvents
    const listener = { queue, events, subscription: subscribe(events, [plan], this.#log) }
    this.#listeners.push(listener)

    return listener
  }

  #run(queue: QueueRef, events: QueueEvents): void {
    // Resolves only once the listener closes, so nothing waits for it.
    events.run().catch((err: unknown) => this.#log.error({ err, queue: queue.name }, 'BullMQ queue events stopped'))
  }

  async #close({ queue, events, subscription }: Listener, drainTimeout: Duration): Promise<void> {
    const log = this.#log
    const closed = events
      .close()
      .catch((err: unknown) => log.error({ err, queue: queue.name }, 'Cannot close the BullMQ queue events'))
      .then(() => subscription.settled())

    if (!(await settledWithin(closed, drainTimeout))) {
      log.warn({ queue: queue.name, drainTimeoutMs: drainTimeout }, 'Cannot close the BullMQ queue events in time')
    }
  }
}

// BullMQ puts a queue's options under each node's own; `addBulk` takes none, so the nodes carry them instead.
function withJobDefaults(Base: BullMQClasses['FlowProducer'], defaults: ReadonlyMap<string, DefaultJobOptions>) {
  return class extends Base {
    override add(flow: FlowJob, opts?: FlowOpts) {
      const queuesOptions = opts?.queuesOptions
      if (queuesOptions === undefined) {
        return super.add(fillNode(flow, defaults), opts)
      }

      const merged = new Map(defaults)
      for (const [name, given] of Object.entries(queuesOptions)) {
        const own = defaults.get(name)
        if (own !== undefined) {
          merged.set(name, { ...own, ...given.defaultJobOptions })
        }
      }
      return super.add(fillNode(flow, merged), opts)
    }

    override addBulk(flows: FlowJob[]) {
      return super.addBulk(flows.map(flow => fillNode(flow, defaults)))
    }
  }
}

function fillNode<T extends FlowJob | FlowJobNode>(node: T, defaults: ReadonlyMap<string, DefaultJobOptions>): T {
  const own = defaults.get(node.queueName)
  return {
    ...node,
    ...(own !== undefined && { opts: { ...own, ...node.opts } }),
    ...(node.children !== undefined && { children: node.children.map(child => fillNode(child, defaults)) }),
  } as T
}
