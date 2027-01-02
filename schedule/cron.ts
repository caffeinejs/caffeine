import { inspect, type InspectContext } from 'node:util'

import { Day, type Duration, formatDuration, Hour, Minute, Second } from '@caffeinejs/std/duration'
import {
  Cron,
  CronDate,
  type CronFixedTimeRule as CronerFixedTimeRule,
  type CronMode as CronerMode,
  type CronOptions as CronerOptions,
} from 'croner'

import { refused } from './errors.js'
import type { JobLockOptions } from './lock.js'

/** A scheduled job, as croner runs it: pause it, list its next runs or describe it. */
export type CronJob<T = any> = Cron<T>
export type CronMode = CronerMode
export type CronFixedTimeRule = CronerFixedTimeRule
/** A cron expression, or the one date a job runs at. */
export type CronExpression = string | Date

/** croner's options. `T` is the type of `context`. */
export interface CronOptions<T = undefined> extends Omit<
  CronerOptions<T>,
  'name' | 'catch' | 'kill' | 'legacyMode' | 'interval'
> {
  /** The least time between two runs, such as `15 * Minute`. */
  interval?: Duration
  /** How this job uses the lock of the application. `false` runs it in every replica. */
  lock?: false | JobLockOptions
}

// The units of `*/n`, with how many make up the next one.
const UNITS = [
  [Hour, 24, '0 ', ' * * *'],
  [Minute, 60, '', ' * * * *'],
  [Second, 60, '', ' * * * * *'],
] as const

/** A croner job that says whether it is paused. */
export class PausableCron extends Cron<any> {
  #paused = this.options.paused === true

  get paused(): boolean {
    return this.#paused
  }

  // Both give `false` for a job that has ended, and then change nothing.
  override pause(): boolean {
    const done = super.pause()
    this.#paused ||= done

    return done
  }

  override resume(): boolean {
    const done = super.resume()
    this.#paused &&= !done

    return done
  }
}

/** A croner job that does not run yet. `timezone` is for a job that sets neither its own nor an offset. */
export function newCron(
  name: string,
  expression: CronExpression,
  { interval, lock: _lock, ...options }: CronOptions<any>,
  timezone?: string,
): PausableCron {
  // croner counts in seconds and drops the rest, so half a second would be no interval at all.
  if (interval !== undefined && interval % Second !== 0) {
    throw refused(`Cannot schedule job "${name}": interval "${formatDuration(interval)}" is not whole seconds`, [
      'Pass a duration such as 15 * Minute',
    ])
  }

  let job: PausableCron
  let never: boolean
  try {
    const given: CronerOptions<any> = {
      ...options,
      timezone: options.timezone ?? (options.utcOffset === undefined ? timezone : undefined),
      protect: options.protect ?? true,
      interval: interval === undefined ? undefined : interval / Second,
      // What `CronOptions` leaves out: an object typed wider than it can still hold them. A name would add the job to a
      // list croner keeps for the whole process.
      name: undefined,
      catch: undefined,
      kill: undefined,
      legacyMode: undefined,
    }
    job = new PausableCron(expression, given)
    job.name = name
    // `nextRun` is also what refuses an unknown timezone.
    never = job.nextRun() === null && !matches(expression, given)
  } catch (cause) {
    throw refused(
      `Cannot schedule job "${name}" on "${String(expression)}": ${(cause as Error).message}`,
      [
        'Write an expression of five fields, such as "0 3 * * *", or six with seconds first',
        'Or correct the option the message names, such as a timezone like "Europe/Lisbon"',
      ],
      cause,
    )
  }
  if (never) {
    throw refused(`Cannot schedule job "${name}": "${String(expression)}" matches no date`, [
      'Check the day and the month, such as 30 February',
    ])
  }

  // Hidden, so that a copy or a loop over the job's keys does not see it.
  Object.defineProperty(job, inspect.custom, {
    value: (depth: number, options: InspectContext) => describeJob(job, depth, options),
  })

  return job
}

/** A date given to `job`, as a moment that neither a change of the object nor another timezone moves. */
export function momentOf(date: CronOptions<any>['startAt'], job: CronJob): CronOptions<any>['startAt'] {
  return date && new CronDate(date, job.options.timezone ?? job.options.utcOffset)
}

// Without the job's `context`, which may hold a secret.
function describeJob(job: CronJob, depth: number, options: InspectContext): string {
  if (depth < 0) {
    return options.stylize('[CronJob]', 'special')
  }

  const state = {
    name: job.name,
    expression: job.getPattern() ?? job.getOnce(),
    // In seconds on a croner job, and 0 when it has none.
    ...(job.options.interval ? { interval: formatDuration(job.options.interval * Second) } : {}),
    nextRun: job.nextRun(),
    running: job.isRunning(),
    busy: job.isBusy(),
  }

  return `CronJob ${inspect(state, { ...options, depth })}`
}

// Whether the expression has any date at all, past or future: a job that has ended is no mistake.
function matches(expression: CronExpression, options: CronerOptions<any>): boolean {
  const probe = new Cron(expression, { ...options, startAt: undefined, stopAt: undefined, maxRuns: undefined })

  return probe.nextRun() !== null || probe.previousRuns(1).length > 0
}

/** What runs on every multiple of `interval`, or `undefined` when it is not a positive number of whole seconds. */
export function everyCron(
  interval: Duration,
  startAt?: CronOptions<any>['startAt'],
): { expression: string; options: Pick<CronOptions<any>, 'interval' | 'startAt'> } | undefined {
  if (!(interval > 0) || interval % Second !== 0) {
    return undefined
  }
  if (interval === Day) {
    return { expression: '0 0 * * *', options: { interval: undefined, startAt } }
  }
  for (const [unit, max, before, after] of UNITS) {
    const count = interval / unit
    if (Number.isInteger(count) && count < max && max % count === 0) {
      return { expression: `${before}*/${count}${after}`, options: { interval: undefined, startAt } }
    }
  }

  // No expression says it. From a recent multiple, because croner walks the runs since `startAt`.
  const last = new Date(Math.floor(Date.now() / interval) * interval)
  return { expression: '* * * * * *', options: { interval, startAt: startAt ?? last } }
}
