import type { Logger } from '@caffeinejs/application/logger'
import type { Ctor } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'
import type { Worker } from 'bullmq'

import type { JobProcessor, JobWrapper } from '../config.js'
import { createDispatcher } from './dispatcher.js'
import { settledWithin, subscribe, type Subscription } from './events.js'
import type { WorkerPlan } from './plan.js'

// What a handler gets to answer its abort, kept out of the time the application has left.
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
   * Takes no new job and waits for the running ones, up to `drainTimeout`, or less when `timeLeft` leaves less: the
   * wait ends 2 seconds before the time is up. Past it, aborts them, which puts them back in their queue, and waits up
   * to 2 seconds longer, past `timeLeft` too when that leaves less: what the container closes next may still be needed to
   * put them back. It never waits for a handler that ignores its signal, and cannot close the worker under it: the
   * worker's connections stay open until that handler returns, so the process does not end by itself before then. When
   * something else ends the process, BullMQ recovers that job as stalled.
   *
   * `timeLeft` is what the application has left to close, `Infinity` when it has no limit. Only the first call counts.
   */
  stop(timeLeft: Duration = Infinity): Promise<void> {
    this.#stopped ??= this.#stop(timeLeft)
    return this.#stopped
  }

  async #stop(timeLeft: Duration): Promise<void> {
    const drainTimeout = Math.max(0, Math.min(this.#drainTimeout, timeLeft - ABORT_GRACE))
    const closed = this.worker
      .close()
      .catch((err: unknown) => this.#log.error({ err, ...this.#fields() }, 'Cannot close the BullMQ worker'))
      .then(() => this.#subscription.settled())

    if (await settledWithin(closed, drainTimeout)) {
      return
    }

    // The job of a sandboxed file cannot be put back from here: its abort would fail it.
    if (this.#plan.work.kind !== 'file') {
      this.#log.warn(
        { ...this.#fields(), drainTimeoutMs: drainTimeout },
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
