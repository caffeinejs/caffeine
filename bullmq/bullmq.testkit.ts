import { EventEmitter } from 'node:events'

import { Second } from '@caffeinejs/std/duration'
import type { FlowJob, FlowOpts, Job } from 'bullmq'

import type { BullMQClasses, JobProcessor } from './config.js'
import type { InstanceSettings } from './internal/index.js'
import type { ConnectionLookup } from './internal/plan.js'

/** A promise a test settles itself, for holding a handler or a close until it says so. */
export function deferred<T = void>() {
  return Promise.withResolvers<T>()
}

// A BullMQ object that connects to nothing: it keeps its options, and closes when the test lets it.
class FakeObject extends EventEmitter {
  /** How many times `close()` was called. */
  closes = 0
  closed = false
  /** The answer of the object's backend to a store read. */
  backendAnswer: () => Promise<boolean> = async () => false

  readonly #closeGate: Promise<void> | undefined

  constructor(
    readonly name: string,
    readonly opts: Record<string, any>,
    closeGate?: Promise<void>,
  ) {
    super()
    this.#closeGate = closeGate
  }

  getBackend(): { hasQueueMetaField(field: string): Promise<boolean> } {
    return { hasQueueMetaField: () => this.backendAnswer() }
  }

  async close(): Promise<void> {
    this.closes++
    await this.finish()
    this.closed = true
    this.emit('closed')
  }

  /** What `close()` waits for. */
  protected async finish(): Promise<void> {
    await this.#closeGate
  }
}

export class FakeQueue extends FakeObject {}

export class FakeQueueEventsProducer extends FakeObject {}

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
  readonly #running = deferred()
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

export class FakeQueueEvents extends FakeRunner {}

export class FakeWorker extends FakeRunner {
  paused = false
  readonly cancelled: (string | undefined)[] = []

  readonly #jobs = new Map<Promise<unknown>, AbortController>()

  constructor(
    name: string,
    readonly processor: JobProcessor | string | URL,
    opts: Record<string, any>,
    closeGate?: Promise<void>,
  ) {
    super(name, opts, closeGate)
  }

  isPaused(): boolean {
    return this.paused
  }

  cancelAllJobs(reason?: string): void {
    this.cancelled.push(reason)
    this.#jobs.forEach(controller => controller.abort(reason))
  }

  /** Runs a job as BullMQ does: with a signal only for a processor that declares it. */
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

  protected override async finish(): Promise<void> {
    await Promise.allSettled(this.#jobs.keys())
    await super.finish()
  }
}

export interface FakeBullMQ {
  readonly classes: BullMQClasses
  readonly queues: FakeQueue[]
  readonly workers: FakeWorker[]
  readonly queueEvents: FakeQueueEvents[]
  readonly flowProducers: FakeFlowProducer[]
  readonly queueEventsProducers: FakeQueueEventsProducer[]
}

/** BullMQ's classes with no server behind them, and every object constructed from them, in order. */
export function fakeBullMQ({ closeGate }: { closeGate?: Promise<void> } = {}): FakeBullMQ {
  const queues: FakeQueue[] = []
  const workers: FakeWorker[] = []
  const queueEvents: FakeQueueEvents[] = []
  const flowProducers: FakeFlowProducer[] = []
  const queueEventsProducers: FakeQueueEventsProducer[] = []

  const keep = <T>(list: T[], made: T): T => {
    list.push(made)
    return made
  }

  // A constructor that returns an object hands that object over, so each `new` is recorded.
  const classes = {
    Queue: function (name: string, opts: object) {
      return keep(queues, new FakeQueue(name, opts, closeGate))
    },
    Worker: function (name: string, processor: JobProcessor | string | URL, opts: object) {
      return keep(workers, new FakeWorker(name, processor, opts, closeGate))
    },
    QueueEvents: function (name: string, opts: object) {
      return keep(queueEvents, new FakeQueueEvents(name, opts, closeGate))
    },
    QueueEventsProducer: function (name: string, opts: object) {
      return keep(queueEventsProducers, new FakeQueueEventsProducer(name, opts, closeGate))
    },
    FlowProducer: class extends FakeFlowProducer {
      constructor(opts: object) {
        super('flow', opts, closeGate)
        flowProducers.push(this)
      }
    },
  }

  return {
    classes: classes as unknown as BullMQClasses,
    queues,
    workers,
    queueEvents,
    flowProducers,
    queueEventsProducers,
  }
}

/** What the builder settles on for an instance with nothing set but the fake BullMQ classes. */
export function instanceSettings(given: Partial<InstanceSettings> = {}): InstanceSettings {
  return {
    label: 'bullmq',
    config: {},
    flags: {},
    classes: fakeBullMQ().classes,
    defaultJobOptions: {},
    defaultWorkerOptions: {},
    flowProducer: {},
    queues: new Map(),
    registrations: [],
    around: [],
    notRetryable: [],
    startWorkers: true,
    drainTimeout: 20 * Second,
    ...given,
  }
}

/** The connection lookup of a plan whose settings name no container key. */
export const noLookup: ConnectionLookup = () => {
  throw new Error('No key was expected')
}
