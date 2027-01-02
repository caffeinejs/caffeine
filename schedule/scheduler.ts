import { inspect, type InspectContext } from 'node:util'

import type { ApplicationAvailability } from '@caffeinejs/application/health'
import type { Logger } from '@caffeinejs/application/logger'
import { token } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'

import { type CronExpression, type CronJob, type CronOptions, momentOf, newCron, type PausableCron } from './cron.js'
import { type ErrorHandlers, handleFailure } from './error_handler.js'
import { ErrScheduleUnknownJob, refused } from './errors.js'
import { publishRun, ScheduleEvents } from './events.js'
import {
  checkLockOptions,
  defaultHold,
  holdLock,
  type JobLock,
  type JobLockOptions,
  lockOptions,
  takeLock,
} from './lock.js'

// What a job gets to answer its abort, kept out of the time the application has left.
const ABORT_GRACE: Duration = 2 * Second

/** What a job receives first. */
export interface RunContext {
  readonly name: string
  /**
   * Aborts when the application cannot wait for the job any longer, or when the run loses its lock. Pass it to what the
   * job calls.
   */
  readonly signal: AbortSignal
  /**
   * The fencing token of the run's lock, absent when there is none. It grows with each run: send it with each write,
   * and have the store refuse, in the same step, a number lower than the last it accepted.
   */
  readonly fencingToken?: number
  readonly job: CronJob
}

/** The work of a job. `context` is the `context` of its options. */
export type JobFunction<T = undefined> = (run: RunContext, context: T) => unknown

export interface TriggerResult {
  /**
   * `false` when the job did not run: it was already running, its lock was not granted, or the application is not
   * running.
   */
  readonly executed: boolean
}

export interface Scheduler extends Iterable<[name: string, job: CronJob]> {
  /** Every job, by its name. */
  readonly jobs: ReadonlyMap<string, CronJob>
  /** Emits `run` when a run ends or is skipped. */
  readonly events: ScheduleEvents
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
  /**
   * Gives a job another expression or date, and keeps the rest of it. Returns its new croner job: the one before it is
   * stopped for good.
   *
   * @throws {@link ErrScheduleUnknownJob} when no job has that name.
   * @throws {@link ErrScheduleConfiguration} when the expression cannot work. The job keeps its time.
   */
  reschedule(name: string, expression: CronExpression): CronJob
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
  job: PausableCron
  /** What the job keeps when it gets another expression. */
  readonly options: CronOptions<any>
  /** What croner calls for each run. It never rejects. */
  readonly run: (job: CronJob, context: unknown) => Promise<void>
  /** The last run, ended or not. Resolves to whether the job ran, and rejects with what it failed with. */
  last?: Promise<boolean>
}

interface Run {
  readonly entry: Entry
  readonly controller: AbortController
  readonly done: Promise<boolean>
}

export class CaffeineScheduler implements Scheduler {
  readonly events: ScheduleEvents

  readonly #entries = new Map<string, Entry>()
  // The runs in progress.
  readonly #runs = new Set<Run>()
  readonly #log: Logger
  readonly #handlers: ErrorHandlers
  readonly #timezone: string | undefined
  readonly #lock: JobLock | undefined
  readonly #lockDefaults: JobLockOptions
  readonly #availability: ApplicationAvailability | undefined
  #running = false

  constructor(
    log: Logger,
    handlers: ErrorHandlers,
    timezone: string | undefined,
    lock?: JobLock,
    lockDefaults?: JobLockOptions,
    availability?: ApplicationAvailability,
  ) {
    checkLockOptions('Cannot lock jobs', lockDefaults ?? {})
    this.events = new ScheduleEvents(log)
    this.#log = log
    this.#handlers = handlers
    this.#timezone = timezone
    this.#lock = lock
    this.#lockDefaults = lockDefaults ?? {}
    this.#availability = availability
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

  /** `add`, for a job with error handlers of its own, and with options (`timing`) that another expression does not keep. */
  register(
    name: string,
    expression: CronExpression,
    work: JobFunction<any>,
    options: CronOptions<any>,
    handlers: readonly ErrorHandlers[],
    timing?: CronOptions<any>,
  ): CronJob {
    if (this.#entries.get(name)?.job.isStopped() === false) {
      throw refused(`Cannot schedule job "${name}": another job has that name`, [
        'Give each job a name of its own',
        'Or remove the other job first, with Scheduler.remove',
      ])
    }
    if (this.#lock === undefined && options.lock) {
      throw refused(`Cannot schedule job "${name}": it has lock options, and Schedule has no lock`, [
        'Give Schedule a lock, such as Schedule(s => s.lock(DistLock))',
        'Or remove the lock options of the job',
      ])
    }

    const lock =
      this.#lock === undefined || options.lock === false
        ? undefined
        : lockOptions(name, this.#lockDefaults, options.lock)
    const job = newCron(name, expression, { ...options, ...timing }, this.#timezone)
    const entry: Entry = {
      job,
      // A copy: the caller may use the object for another job too.
      options: {
        ...options,
        startAt: momentOf(options.startAt, job),
        stopAt: momentOf(options.stopAt, job),
      },
      run: async (job, context) => {
        const controller = new AbortController()
        const { promise: done, resolve } = Promise.withResolvers<boolean>()
        const current: Run = { entry, controller, done }
        // Before the work starts: its first step may reschedule the job.
        this.#runs.add(current)
        resolve(this.#run(work, { name, signal: controller.signal, job }, controller, context, handlers, lock))
        // After that step, so that `trigger` gets this run and not one that step triggered.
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

  reschedule(name: string, expression: CronExpression): CronJob {
    const entry = this.#entries.get(name)
    if (entry === undefined) {
      throw new ErrScheduleUnknownJob(name, 'reschedule')
    }

    const { job: old, options } = entry
    const state = { paused: old.paused, maxRuns: old.runsLeft(), context: old.options.context }
    // Before anything changes: this throws when the expression cannot work.
    const job = newCron(name, expression, { ...options, ...state }, this.#timezone)
    const inProgress = [...this.#runs].filter(run => run.entry === entry).map(run => run.done)
    const busy = inProgress.length > 0
    old.stop()
    entry.job = job
    if (this.#running) {
      job.schedule(busy ? takeOver(entry.run, inProgress) : entry.run)
      if (busy) {
        void job.trigger()
      }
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
    const last = entry.last!
    await ended

    return { executed: await last }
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

    const names = () => [...this.#runs].map(run => run.entry.job.name)
    this.#log.warn({ jobs: names() }, 'Cannot wait longer for the running jobs: aborting them')
    for (const { controller } of this.#runs) {
      controller.abort()
    }

    if (!(await settledWithin(done, ABORT_GRACE))) {
      this.#log.warn({ jobs: names() }, 'Cannot stop every job in time: leaving the ones still running behind')
    }
  }

  /** Resolves to whether the job ran. */
  async #run(
    work: JobFunction<any>,
    run: RunContext,
    controller: AbortController,
    context: unknown,
    handlers: readonly ErrorHandlers[],
    lock: JobLockOptions | undefined,
  ): Promise<boolean> {
    const { name } = run
    let duration: Duration | undefined
    const timed = async (): Promise<void> => {
      const started = performance.now()
      try {
        await work(run, context)
      } finally {
        duration = performance.now() - started
      }
    }

    try {
      if (lock === undefined) {
        await timed()
      } else {
        // A replica that shuts down leaves the run to one with the time to finish it.
        const closing = this.#availability?.draining === true
        // Set: only a scheduler with a lock service gives a job options for one.
        const lease = closing ? undefined : await takeLock(this.#lock!, name, lock.ttl)
        if (lease === undefined) {
          publishRun(this.events, { name, outcome: 'skipped' })
          return false
        }
        run = { ...run, fencingToken: lease.fencingToken }
        await holdLock(lease, lock.hold ?? defaultHold(run.job), controller, timed)
      }
    } catch (thrown) {
      const error = await handleFailure(thrown, run, handlers, this.#handlers, this.#log)
      publishRun(this.events, { name, outcome: 'failed', duration, error })
      throw error
    }
    publishRun(this.events, { name, outcome: 'executed', duration })

    return true
  }
}

/** Calls `run`, after a first call that lasts as long as `inProgress`, so that `protect` and `trigger` see those. */
function takeOver(run: Entry['run'], inProgress: readonly Promise<boolean>[]): Entry['run'] {
  let first = true

  return async (job, context) => {
    if (!first) {
      return run(job, context)
    }
    first = false
    await Promise.allSettled(inProgress)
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
