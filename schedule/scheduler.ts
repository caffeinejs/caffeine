import type { Logger } from '@caffeinejs/application/logger'
import { token } from '@caffeinejs/di'
import { type Duration, Second } from '@caffeinejs/std/duration'

import { ErrScheduleUnknownJob } from './errors.js'

// The longest a timer sleeps before it looks at the clock again, so a clock set forward, or a machine that was
// suspended, delays a run by this much at most. It also keeps every delay inside what a timer can wait.
const MAX_SLEEP: Duration = 30 * Second
// What a job gets to answer its abort, kept out of the time the application has left.
const ABORT_GRACE: Duration = 2 * Second

/** What a job's method receives. */
export interface ScheduledRun {
  /** Aborts when the application cannot wait for the job any longer. Pass it to what the job calls. */
  readonly signal: AbortSignal
}

/** A job, as {@link Scheduler.jobs} lists it. */
export interface ScheduledJob {
  readonly name: string
  /** `undefined` when no run is planned, such as for a job that is turned off. */
  readonly nextRun: Date | undefined
}

export interface TriggerResult {
  /** `false` when the job was already running, or the scheduler has stopped. */
  readonly executed: boolean
}

/** Lists the scheduled jobs and runs one on demand. */
export interface Scheduler {
  jobs(): readonly ScheduledJob[]
  /**
   * Runs a job now, even one that is turned off, and waits for it. Rejects when the job fails, with what it threw.
   *
   * @throws {@link ErrScheduleUnknownJob} when no job has that name.
   */
  trigger(name: string): Promise<TriggerResult>
}

export const Scheduler = token<Scheduler>(Symbol.for('@caffeinejs/schedule:scheduler'))

/** A job ready to run. */
export interface Job {
  readonly name: string
  readonly run: (run: ScheduledRun) => unknown
  // The first time due after `after`, both epoch milliseconds. A job that is turned off has none.
  readonly next?: (after: number) => number | undefined
}

interface Slot {
  readonly job: Job
  due?: number
  timer?: ReturnType<typeof setTimeout>
  /** Set while the job runs. */
  running?: AbortController
  /** The last run, settled or not. */
  done?: Promise<void>
}

export class CaffeineScheduler implements Scheduler {
  readonly #slots: ReadonlyMap<string, Slot>
  readonly #log: Logger
  #stopped = false

  constructor(jobs: readonly Job[], log: Logger) {
    this.#slots = new Map(jobs.map(job => [job.name, { job }]))
    this.#log = log
  }

  jobs(): readonly ScheduledJob[] {
    return [...this.#slots.values()].map(({ job, due }) => ({
      name: job.name,
      nextRun: due === undefined ? undefined : new Date(due),
    }))
  }

  async trigger(name: string): Promise<TriggerResult> {
    const slot = this.#slots.get(name)
    if (slot === undefined) {
      throw new ErrScheduleUnknownJob(name)
    }
    if (this.#stopped || slot.running !== undefined) {
      return { executed: false }
    }
    await this.#run(slot)

    return { executed: true }
  }

  start(): void {
    const now = Date.now()
    for (const slot of this.#slots.values()) {
      slot.due = slot.job.next?.(now)
      this.#arm(slot)
    }
  }

  /** Plans no more runs, waits for the running ones, and aborts those still running when `timeLeft` runs short. */
  async stop(timeLeft: Duration): Promise<void> {
    this.#stopped = true
    const slots = [...this.#slots.values()]
    for (const slot of slots) {
      clearTimeout(slot.timer)
      slot.due = undefined
    }

    const done = Promise.allSettled(slots.map(slot => slot.done ?? Promise.resolve()))
    // No timer waits forever.
    if (timeLeft === Infinity) {
      await done
      return
    }
    if (await settledWithin(done, Math.max(0, timeLeft - ABORT_GRACE))) {
      return
    }

    const names = () => slots.filter(({ running }) => running !== undefined).map(({ job }) => job.name)
    this.#log.warn({ jobs: names() }, 'Cannot wait longer for the running jobs: aborting them')
    for (const { running } of slots) {
      running?.abort()
    }

    if (!(await settledWithin(done, ABORT_GRACE))) {
      this.#log.warn({ jobs: names() }, 'Cannot stop every job in time: leaving the ones still running behind')
    }
  }

  #arm(slot: Slot): void {
    if (slot.due !== undefined) {
      // Node warns about a delay below 0, which a busy process can reach.
      const delay = Math.min(Math.max(0, slot.due - Date.now()), MAX_SLEEP)
      slot.timer = setTimeout(() => this.#tick(slot), delay)
    }
  }

  #tick(slot: Slot): void {
    const now = Date.now()
    if (now < slot.due!) {
      this.#arm(slot)
      return
    }

    // From now, not from the time that was due: however many runs a busy process missed, this one stands for them all.
    slot.due = slot.job.next!(now)
    this.#arm(slot)

    // A job never overlaps itself: a run due while the one before it is running is skipped.
    if (slot.running === undefined) {
      this.#run(slot).catch(() => {
        // `#call` has logged it, and a planned run has no caller to tell.
      })
    }
  }

  #run(slot: Slot): Promise<void> {
    slot.done = this.#call(slot)
    return slot.done
  }

  async #call(slot: Slot): Promise<void> {
    // Set before the call, so a job that triggers itself is told it is already running.
    slot.running = new AbortController()
    try {
      await slot.job.run({ signal: slot.running.signal })
    } catch (err) {
      this.#log.error({ err, job: slot.job.name }, 'A scheduled job failed')
      throw err
    } finally {
      slot.running = undefined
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
