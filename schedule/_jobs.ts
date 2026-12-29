import type { ConfigSnapshot } from '@caffeinejs/application/config'
import { type Binding, type Container, reflect, Scopes } from '@caffeinejs/di'
import { type Duration, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import { Cron as CronExpression } from 'croner'

import { Cron, Every, type JobSetting } from './decorators.js'
import { ErrScheduleConfiguration } from './errors.js'
import type { Job, ScheduledRun } from './scheduler.js'

type Instance = Record<string | symbol, (run: ScheduledRun) => unknown>

type Next = NonNullable<Job['next']>

/** The jobs of every class bound in the container. It builds none of them. */
export function planJobs(
  container: Pick<Container, 'getBindingsBy' | 'wrapBinding'>,
  config: ConfigSnapshot<unknown>,
  timezone: string | undefined,
): Job[] {
  const jobs: Job[] = []
  const owners = new Map<string, string>()

  for (const { key, binding } of container.getBindingsBy(() => true)) {
    const type = binding.type ?? (typeof key === 'function' ? key : undefined)
    if (type === undefined) {
      continue
    }

    for (const [method, definition] of [...reflect.members(type, Cron), ...reflect.members(type, Every)]) {
      const { name } = definition
      const owner = `${type.name}.${String(method)}`

      if (binding.scopeID !== Scopes.SINGLETON) {
        throw refused(`Cannot schedule job "${name}": "${type.name}" is not a singleton`, [
          'Give the class @Lifetime(Scopes.SINGLETON)',
          'Or inject what must be new for each run with $i.provide(...) and get it inside the method',
        ])
      }

      const first = owners.get(name)
      if (first !== undefined) {
        throw refused(`Cannot schedule job "${name}": both "${first}" and "${owner}" declare it`, [
          'Give each job a name of its own',
          'Or bind the class once, when both are the same method',
        ])
      }
      owners.set(name, owner)

      const provider = container.wrapBinding(binding as Binding<Instance>)
      const run = (scheduled: ScheduledRun) => provider.get()[method]!(scheduled)

      let next: Next
      if ('expression' in definition) {
        const own = definition.timezone === undefined ? undefined : read(definition.timezone, config)
        next = cronNext(read(definition.expression, config), own ?? timezone, name)
      } else {
        next = everyNext(read(definition.interval, config), name)
      }

      const off = definition.enabled !== undefined && read(definition.enabled, config) === false
      jobs.push(off ? { name, run } : { name, run, next })
    }
  }

  return jobs
}

function read<T>(setting: JobSetting<T, any>, config: ConfigSnapshot<unknown>): T {
  // The cast: a `T` that is itself a function is not a setting, and TypeScript cannot rule it out.
  return typeof setting === 'function'
    ? (setting as (kit: { config: ConfigSnapshot<unknown> }) => T)({ config })
    : setting
}

function cronNext(expression: string, timezone: string | undefined, job: string): Next {
  if (timezone !== undefined) {
    requireTimezone(timezone, job)
  }

  let cron: CronExpression
  try {
    cron = new CronExpression(expression, { timezone })
  } catch (err) {
    throw refused(
      `Cannot schedule job "${job}": "${expression}" is not a cron expression`,
      ['Write five fields, such as "0 3 * * *", or six with seconds first'],
      err,
    )
  }

  const next: Next = after => cron.nextRun(new Date(after))?.getTime()
  if (next(Date.now()) === undefined) {
    throw refused(`Cannot schedule job "${job}": "${expression}" matches no future date`, [
      'Check the day and the month, such as 30 February',
      'Or remove the job, when its year has passed',
    ])
  }

  return next
}

// `new CronExpression` accepts an unknown timezone, failing on the first run time, and reads '' as none.
function requireTimezone(timezone: string, job: string): void {
  let cause: unknown

  // `Intl` accepts an offset as a timezone.
  if (!/^[+-]/.test(timezone)) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone })
      return
    } catch (err) {
      cause = err
    }
  }

  throw refused(
    `Cannot schedule job "${job}": "${timezone}" is not a timezone name`,
    ['Use a name such as "Europe/Lisbon" or "UTC"'],
    cause,
  )
}

function everyNext(interval: Duration, job: string): Next {
  if (!Number.isFinite(interval) || interval <= 0) {
    const text = typeof interval === 'number' ? formatDuration(interval) : String(interval)
    throw refused(`Cannot schedule job "${job}": interval "${text}" is not a positive duration`, [
      'Pass a duration such as 5 * Minute',
    ])
  }

  const step = Math.ceil(interval)

  return after => (Math.floor(after / step) + 1) * step
}

function refused(message: string, solutions: readonly string[], cause?: unknown): ErrScheduleConfiguration {
  return new ErrScheduleConfiguration(
    errMessage(message)
      .solutions(...solutions)
      .reference('@caffeinejs/schedule', ErrScheduleConfiguration)
      .build(),
    cause === undefined ? undefined : { cause },
  )
}
