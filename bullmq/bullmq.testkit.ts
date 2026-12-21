import { Second } from '@caffeinejs/std/duration'

import type { BullMQClasses, JobProcessor } from './config.js'
import type { InstanceSettings } from './internal/index.js'
import type { ConnectionLookup } from './internal/plan.js'
import * as fakes from './testing/index.js'

/** A promise a test settles itself, for holding a handler or a close until it says so. */
export function deferred<T = void>() {
  return Promise.withResolvers<T>()
}

interface Fake {
  getBackend(): { hasQueueMetaField(field: string): Promise<boolean> }
  close(): Promise<void>
}

// What this package's tests need from a fake and an application's do not.
function withKnobs<T extends new (...args: any[]) => Fake>(Base: T) {
  return class extends Base {
    /** How many times `close()` was called. */
    closes = 0
    /** What `close()` waits for first. */
    closeGate: Promise<void> | undefined
    /** The answer of the object's backend to a store read. */
    backendAnswer: () => Promise<boolean> = async () => false

    override getBackend() {
      return { hasQueueMetaField: () => this.backendAnswer() }
    }

    override async close(): Promise<void> {
      this.closes++
      await this.closeGate
      await super.close()
    }
  }
}

export class FakeQueue extends withKnobs(fakes.FakeQueue) {}

export class FakeQueueEventsProducer extends withKnobs(fakes.FakeQueueEventsProducer) {}

export class FakeFlowProducer extends withKnobs(fakes.FakeFlowProducer) {}

export class FakeQueueEvents extends withKnobs(fakes.FakeQueueEvents) {}

export class FakeWorker extends withKnobs(fakes.FakeWorker) {
  paused = false
  readonly cancelled: (string | undefined)[] = []

  constructor(
    name: string,
    processor: JobProcessor | string | URL,
    opts: Record<string, any>,
    closeGate?: Promise<void>,
  ) {
    super(name, processor, opts)
    this.closeGate = closeGate
  }

  override isPaused(): boolean {
    return this.paused
  }

  override cancelAllJobs(reason?: string): void {
    this.cancelled.push(reason)
    super.cancelAllJobs(reason)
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

/** The fakes with this package's knobs, every `close()` held until `closeGate` settles. */
export function fakeBullMQ({ closeGate }: { closeGate?: Promise<void> } = {}): FakeBullMQ {
  const queues: FakeQueue[] = []
  const workers: FakeWorker[] = []
  const queueEvents: FakeQueueEvents[] = []
  const flowProducers: FakeFlowProducer[] = []
  const queueEventsProducers: FakeQueueEventsProducer[] = []

  const keep = <T extends { closeGate: Promise<void> | undefined }>(list: T[], made: T): T => {
    made.closeGate = closeGate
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
        keep(flowProducers, this)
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
