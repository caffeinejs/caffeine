import type { Logger } from '@caffeinejs/application/logger'
import type { Ctor } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'
import type { Worker } from 'bullmq'

import type { JobProcessor, JobWrapper } from '../config.js'
import { createDispatcher } from './dispatcher.js'
import { settledWithin, subscribe, type Subscription } from './events.js'
import type { WorkerPlan } from './plan.js'

// What a handler gets to answer its abort. With the default `drainTimeout` it stays inside the time an application has
// to close on Kubernetes.
const ABORT_GRACE: Duration = 2 * Second

export interface WorkerHostOptions {
  readonly plan: WorkerPlan
  readonly create: (processor: JobProcessor | string | URL) => Worker
  readonly around: readonly JobWrapper[]
  readonly notRetryable: readonly Ctor<Error>[]
  readonly drainTimeout: Duration
  readonly log: Logger
}

/** Owns one queue's worker: what it runs, when it starts and how long stopping it may take. */
export class WorkerHost {
  readonly worker: Worker
  readonly #plan: WorkerPlan
  readonly #drainTimeout: Duration
  readonly #log: Logger
  readonly #subscription: Subscription
  #started = false
  #stopping = false
  #stopped?: Promise<void>

  constructor({ plan, create, around, notRetryable, drainTimeout, log }: WorkerHostOptions) {
    const { work } = plan
    this.#plan = plan
    this.#drainTimeout = drainTimeout
    this.#log = log

    this.worker = create(
      work.kind === 'file'
        ? work.file
        : createDispatcher({ ...plan, work }, { around, notRetryable, log, stopping: () => this.#stopping }),
    )
    this.#subscription = subscribe(this.worker, work.kind === 'class' ? [work] : [], log)
  }

  get started(): boolean {
    return this.#started
  }

  /** Takes in jobs. `run()` resolves only once the worker closes, so nothing waits for it. */
  start(): void {
    this.#started = true
    this.worker.run().catch((err: unknown) => this.#log.error({ err, ...this.#fields() }, 'The BullMQ worker stopped'))
  }

  /**
   * Takes no new job and waits for the running ones, up to `drainTimeout`. Past it, aborts them, which puts them back
   * in their queue, and waits a little longer. It never waits for a handler that ignores its signal: BullMQ recovers
   * that job as stalled once the process ends.
   */
  stop(): Promise<void> {
    this.#stopped ??= this.#stop()
    return this.#stopped
  }

  async #stop(): Promise<void> {
    const closed = this.worker
      .close()
      .then(() => this.#subscription.settled())
      .catch((err: unknown) => this.#log.error({ err, ...this.#fields() }, 'Cannot close the BullMQ worker'))

    if (await settledWithin(closed, this.#drainTimeout)) {
      return
    }

    // The job of a sandboxed file cannot be put back from here: its abort would fail it.
    if (this.#plan.work.kind !== 'file') {
      this.#log.warn(
        { ...this.#fields(), drainTimeoutMs: this.#drainTimeout },
        'Cannot drain the BullMQ worker in time: aborting its jobs, which go back to their queue',
      )
      this.#stopping = true
      this.worker.cancelAllJobs('The application is stopping')

      if (await settledWithin(closed, ABORT_GRACE)) {
        return
      }
    }

    this.#log.warn(this.#fields(), 'Cannot close the BullMQ worker in time: leaving its running jobs behind')
  }

  #fields(): { queue: string; processor: string } {
    return { queue: this.#plan.queue.name, processor: this.#plan.owner }
  }
}
