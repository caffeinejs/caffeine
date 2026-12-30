import { inspect, type InspectContext } from 'node:util'

import type { Logger } from '@caffeinejs/application/logger'
import { token } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'

import { type CronExpression, type CronJob, type CronOptions, newCron } from './cron.js'
import { type ErrorHandlers, handleFailure } from './error_handler.js'
import { ErrScheduleUnknownJob, refused } from './errors.js'

// What a job gets to answer its abort, kept out of the time the application has left.
const ABORT_GRACE: Duration = 2 * Second

/** What a job receives first. */
export interface RunContext {
  readonly name: string
  /** Aborts when the application cannot wait for the job any longer. Pass it to what the job calls. */
  readonly signal: AbortSignal
  readonly job: CronJob
}

/** The work of a job. `context` is the `context` of its options. */
export type JobFunction<T = undefined> = (run: RunContext, context: T) => unknown

export interface TriggerResult {
  /** `false` when the job did not run: it was already running, or the application is not. */
  readonly executed: boolean
}

export interface Scheduler extends Iterable<[name: string, job: CronJob]> {
  /** Every job, by its name. */
  readonly jobs: ReadonlyMap<string, CronJob>
  /**
   * Adds a job. It starts with the application, or at once when the application is running.
   *
   * @throws {@link ErrScheduleConfiguration} when the job cannot work, or its name is taken.
   */
  add<T = undefined>(
    name: string,
    expression: CronExpression,
    run: JobFunction<NoInfer<T>>,
    options?: CronOptions<T>,
  ): CronJob<T>
  /** Stops a job and forgets it. A run that has started goes on. `false` when no job has that name. */
  remove(name: string): boolean
  /**
   * Runs a job now, even a paused one, and waits for it. Rejects when the job fails.
   *
   * @throws {@link ErrScheduleUnknownJob} when no job has that name.
   */
  trigger(name: string): Promise<TriggerResult>
}

export const Scheduler = token<Scheduler>(Symbol.for('@caffeinejs/schedule:scheduler'))

interface Entry {
  readonly job: CronJob
  /** What croner calls for each run. It never rejects. */
  readonly run: (job: CronJob, context: unknown) => Promise<void>
  /** The last run, ended or not. Rejects with what it failed with. */
  last?: Promise<void>
}

interface Run {
  readonly name: string
  readonly controller: AbortController
  readonly done: Promise<void>
}

export class CaffeineScheduler implements Scheduler {
  readonly #entries = new Map<string, Entry>()
  // The runs in progress.
  readonly #runs = new Set<Run>()
  readonly #log: Logger
  readonly #handlers: ErrorHandlers
  readonly #timezone: string | undefined
  #running = false

  constructor(log: Logger, handlers: ErrorHandlers, timezone: string | undefined) {
    this.#log = log
    this.#handlers = handlers
    this.#timezone = timezone
  }

  get jobs(): ReadonlyMap<string, CronJob> {
    return new Map([...this.#entries].map(([name, { job }]) => [name, job]))
  }

  get [Symbol.toStringTag](): string {
    return 'Scheduler'
  }

  [Symbol.iterator](): IterableIterator<[name: string, job: CronJob]> {
    return this.jobs[Symbol.iterator]()
  }

  [inspect.custom](depth: number, options: InspectContext): string {
    if (depth < 0) {
      return options.stylize('[Scheduler]', 'special')
    }

    return `Scheduler ${inspect({ running: this.#running, jobs: this.jobs }, { ...options, depth })}`
  }

  add<T = undefined>(
    name: string,
    expression: CronExpression,
    run: JobFunction<NoInfer<T>>,
    options: CronOptions<T> = {},
  ): CronJob<T> {
    return this.register(name, expression, run, options, [])
  }

  /** `add`, for a job with error handlers of its own. */
  register(
    name: string,
    expression: CronExpression,
    work: JobFunction<any>,
    options: CronOptions<any>,
    handlers: readonly ErrorHandlers[],
  ): CronJob {
    if (this.#entries.get(name)?.job.isStopped() === false) {
      throw refused(`Cannot schedule job "${name}": another job has that name`, [
        'Give each job a name of its own',
        'Or remove the other job first, with Scheduler.remove',
      ])
    }

    const job = newCron(name, expression, options, this.#timezone)
    const entry: Entry = {
      job,
      run: async (_, context) => {
        const controller = new AbortController()
        const done = this.#call(work, { name, signal: controller.signal, job }, context, handlers)
        const current: Run = { name, controller, done }
        this.#runs.add(current)
        entry.last = done

        try {
          await done
        } catch {
          // Handled already, and `trigger` reads it from `last`. croner awaits no planned run, so a rejection here would
          // crash the process.
        } finally {
          this.#runs.delete(current)
        }
      },
    }
    this.#entries.set(name, entry)
    if (this.#running) {
      job.schedule(entry.run)
    }

    return job
  }

  remove(name: string): boolean {
    this.#entries.get(name)?.job.stop()

    return this.#entries.delete(name)
  }

  async trigger(name: string): Promise<TriggerResult> {
    const entry = this.#entries.get(name)
    if (entry === undefined) {
      throw new ErrScheduleUnknownJob(name)
    }
    const { job } = entry
    // croner's own trigger ignores `protect`.
    if (!this.#running || (job.isBusy() && job.options.protect !== false)) {
      return { executed: false }
    }

    const ended = job.trigger()
    // croner has called the job by now, so this is the run just started.
    const { last } = entry
    await ended
    await last

    return { executed: true }
  }

  start(): void {
    this.#running = true
    for (const { job, run } of this.#entries.values()) {
      job.schedule(run)
    }
  }

  /** Plans no more runs, waits for the running ones, and aborts those still running when `timeLeft` runs short. */
  async stop(timeLeft: Duration): Promise<void> {
    this.#running = false
    for (const { job } of this.#entries.values()) {
      job.stop()
    }

    const done = Promise.allSettled([...this.#runs].map(run => run.done))
    // No timer waits forever.
    if (timeLeft === Infinity) {
      await done
      return
    }
    if (await settledWithin(done, Math.max(0, timeLeft - ABORT_GRACE))) {
      return
    }

    const names = () => [...this.#runs].map(run => run.name)
    this.#log.warn({ jobs: names() }, 'Cannot wait longer for the running jobs: aborting them')
    for (const { controller } of this.#runs) {
      controller.abort()
    }

    if (!(await settledWithin(done, ABORT_GRACE))) {
      this.#log.warn({ jobs: names() }, 'Cannot stop every job in time: leaving the ones still running behind')
    }
  }

  async #call(
    work: JobFunction<any>,
    run: RunContext,
    context: unknown,
    handlers: readonly ErrorHandlers[],
  ): Promise<void> {
    try {
      await work(run, context)
    } catch (error) {
      throw await handleFailure(error, run, handlers, this.#handlers, this.#log)
    }
  }
}

/** Waits for `work`, which never rejects, up to `budget`. Resolves to whether it ended in time. */
async function settledWithin(work: Promise<unknown>, budget: Duration): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), Math.ceil(budget))
  })

  try {
    return await Promise.race([work.then(() => true), expired])
  } finally {
    clearTimeout(timer)
  }
}
