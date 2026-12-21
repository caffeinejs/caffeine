import { EventEmitter } from 'node:events'

import type {
  BulkJobOptions,
  FlowJob,
  FlowOpts,
  Job,
  JobSchedulerTemplateOptions,
  JobsOptions,
  RepeatOptions,
} from 'bullmq'

import type { BullMQClasses, JobProcessor } from '../config.js'

// A BullMQ object that connects to nothing and keeps what it was built with.
class FakeObject extends EventEmitter {
  closed = false

  constructor(
    readonly name: string,
    readonly opts: Record<string, any>,
  ) {
    super()
  }

  getBackend(): { hasQueueMetaField(field: string): Promise<boolean> } {
    return { hasQueueMetaField: async () => false }
  }

  async close(): Promise<void> {
    this.closed = true
    this.emit('closed')
  }
}

/** What a {@link FakeQueue} keeps of a job it was given. {@link FakeWorker.deliver} runs one. */
export interface AddedJob {
  id: string
  name: string
  data: unknown
  opts: JobsOptions
}

/** What a {@link FakeQueue} keeps of a job scheduler it was given. */
export interface AddedJobScheduler {
  id: string
  repeat: Omit<RepeatOptions, 'key'>
  template: { name?: string; data?: unknown; opts?: JobSchedulerTemplateOptions }
}

/**
 * A queue that keeps the jobs and job schedulers it is given and adds them nowhere.
 *
 * Of the methods of BullMQ's `Queue` that reach the store it has `add`, `addBulk` and `upsertJobScheduler`. What they
 * resolve with is a record of the job, not a BullMQ `Job`.
 */
export class FakeQueue extends FakeObject {
  /** Every job `add` and `addBulk` were given, in order. */
  readonly jobs: AddedJob[] = []
  /** Every job scheduler `upsertJobScheduler` was given, in order: a second upsert of one id is a second entry. */
  readonly schedulers: AddedJobScheduler[] = []

  /** The job's id is `opts.jobId`, or else its position among the jobs added, from `'1'`. */
  async add(name: string, data: unknown, opts: JobsOptions = {}): Promise<AddedJob> {
    const job: AddedJob = { id: opts.jobId ?? String(this.jobs.length + 1), name, data, opts }
    this.jobs.push(job)

    return job
  }

  async addBulk(jobs: { name: string; data: unknown; opts?: BulkJobOptions }[]): Promise<AddedJob[]> {
    return Promise.all(jobs.map(({ name, data, opts }) => this.add(name, data, opts)))
  }

  /** Keeps the scheduler and adds no job: a scheduler's runs need a real store. */
  async upsertJobScheduler(
    id: string,
    repeat: Omit<RepeatOptions, 'key'>,
    template: AddedJobScheduler['template'] = {},
  ): Promise<AddedJob> {
    this.schedulers.push({ id, repeat, template })

    return { id: `repeat:${id}`, name: template.name ?? id, data: template.data, opts: template.opts ?? {} }
  }
}

/** A queue events producer that keeps the events it is given and publishes them nowhere. */
export class FakeQueueEventsProducer extends FakeObject {
  /** Every event `publishEvent` was given, in order. */
  readonly published: { eventName: string }[] = []

  async publishEvent<T extends { eventName: string }>(event: T, _maxEvents?: number): Promise<void> {
    this.published.push(event)
  }
}

/** A flow producer that keeps the flows it is given and adds them nowhere. */
export class FakeFlowProducer extends FakeObject {
  /** What the producer was asked to add, in order. */
  readonly calls: { method: 'add' | 'addBulk'; flows: FlowJob[]; opts?: FlowOpts }[] = []

  async add(flow: FlowJob, opts?: FlowOpts): Promise<void> {
    this.calls.push({ method: 'add', flows: [flow], opts })
  }

  async addBulk(flows: FlowJob[]): Promise<void> {
    this.calls.push({ method: 'addBulk', flows })
  }
}

// Runs until it closes, as BullMQ's own do.
class FakeRunner extends FakeObject {
  readonly #running = Promise.withResolvers<void>()
  #ran = false

  run(): Promise<void> {
    this.#ran = true
    return this.#running.promise
  }

  isRunning(): boolean {
    return this.#ran && !this.closed
  }

  override async close(): Promise<void> {
    await super.close()
    this.#running.resolve()
  }
}

/** Queue events that read no stream: a test emits the event its listener waits for. */
export class FakeQueueEvents extends FakeRunner {}

/** A worker that takes no job by itself: a test hands it one with {@link deliver}. */
export class FakeWorker extends FakeRunner {
  readonly #jobs = new Map<Promise<unknown>, AbortController>()

  constructor(
    name: string,
    readonly processor: JobProcessor | string | URL,
    opts: Record<string, any>,
  ) {
    super(name, opts)
  }

  isPaused(): boolean {
    return false
  }

  cancelAllJobs(reason?: string): void {
    this.#jobs.forEach(controller => controller.abort(reason))
  }

  /**
   * Runs a job on the worker's processor, as BullMQ does: with a signal only for a processor that declares it. Resolves
   * with the job's result and rejects with its error. It emits no worker event.
   *
   * A processor given to the constructor by hand must return a promise of its own for each job, a failed one included,
   * as an `async` function does.
   */
  deliver(job: Partial<Job>): Promise<unknown> {
    const processor = this.processor as JobProcessor
    const controller = new AbortController()
    const result =
      processor.length >= 3 ? processor(job as Job, 'token', controller.signal) : processor(job as Job, 'token')
    this.#jobs.set(result, controller)
    result.then(
      () => this.#jobs.delete(result),
      () => this.#jobs.delete(result),
    )

    return result
  }

  /** Waits for the jobs delivered and still running. */
  override async close(): Promise<void> {
    await Promise.allSettled(this.#jobs.keys())
    await super.close()
  }
}

/** What {@link fakeBullMQ} returns: the classes `b.backend(...)` takes, and every object built from them, in order. */
export interface FakeBullMQ {
  readonly classes: BullMQClasses
  readonly queues: FakeQueue[]
  readonly workers: FakeWorker[]
  readonly queueEvents: FakeQueueEvents[]
  readonly queueEventsProducers: FakeQueueEventsProducer[]
  readonly flowProducers: FakeFlowProducer[]
}

/**
 * BullMQ's classes with no server behind them, for a test: `b.backend(fakeBullMQ().classes)`.
 *
 * A queue is listed once something injects it, and a worker once the application starts it or something injects it.
 * Nothing moves a job from a queue to a worker: hand one to {@link FakeWorker.deliver}. Retries, delays, a
 * scheduler's runs and flows happen in the store, so they need a real one.
 */
export function fakeBullMQ(): FakeBullMQ {
  const queues: FakeQueue[] = []
  const workers: FakeWorker[] = []
  const queueEvents: FakeQueueEvents[] = []
  const queueEventsProducers: FakeQueueEventsProducer[] = []
  const flowProducers: FakeFlowProducer[] = []

  const keep = <T>(list: T[], made: T): T => {
    list.push(made)
    return made
  }

  // A constructor that returns an object hands that object over, so each `new` is recorded.
  const classes = {
    Queue: function (name: string, opts: object) {
      return keep(queues, new FakeQueue(name, opts))
    },
    Worker: function (name: string, processor: JobProcessor | string | URL, opts: object) {
      return keep(workers, new FakeWorker(name, processor, opts))
    },
    QueueEvents: function (name: string, opts: object) {
      return keep(queueEvents, new FakeQueueEvents(name, opts))
    },
    QueueEventsProducer: function (name: string, opts: object) {
      return keep(queueEventsProducers, new FakeQueueEventsProducer(name, opts))
    },
    FlowProducer: class extends FakeFlowProducer {
      constructor(opts: object) {
        super('flow', opts)
        flowProducers.push(this)
      }
    },
  }

  return {
    classes: classes as unknown as BullMQClasses,
    queues,
    workers,
    queueEvents,
    queueEventsProducers,
    flowProducers,
  }
}
