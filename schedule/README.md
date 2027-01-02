# @caffeinejs/schedule

Runs methods of a CaffeineJS application on a cron expression or at a fixed interval, with
[croner](https://croner.56k.guru).

```sh
npm install -E @caffeinejs/schedule croner
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Quick start

Install `Schedule(...)`, mark the class with `@ScheduledJobs` and its methods with `@Cron` or `@Every`, and run the
application:

```ts
import { createApplication } from '@caffeinejs/application'
import { Injectable } from '@caffeinejs/di'
import { Cron, Every, type RunContext, Schedule, ScheduledJobs } from '@caffeinejs/schedule'
import { Minute } from '@caffeinejs/std/duration'

@Injectable()
class Reports {
  async build({ signal }: { signal: AbortSignal }): Promise<void> {
    signal.throwIfAborted()
  }
}

@ScheduledJobs([Reports])
class ReportJobs {
  constructor(private readonly reports: Reports) {}

  @Cron('reports.nightly', '0 3 * * *')
  async nightly(run: RunContext) {
    await this.reports.build({ signal: run.signal })
  }

  @Every('cache.warm', 5 * Minute)
  async warm() {}
}

const app = createApplication().install(Schedule(s => s.timezone('Europe/Lisbon')))

await app.run()
```

`@ScheduledJobs` makes the class injectable, so it needs no `@Injectable`, and takes the dependencies of its constructor.
Without it, the class's `@Cron` and `@Every` methods do not run. A controller or a queue processor with jobs needs it too,
with the same dependencies in both decorators.

Every job has a name, unique in the application. It names the job in logs and when you trigger it.

Jobs start during `app.run()`. Features start in the order they are installed, so install `Schedule(...)` after the
features its jobs use.

## Every replica runs every job

Each process of the application runs its own schedule. With three replicas, a nightly job runs three times.

To run each job in one replica at a time, install a lock service and give its key to `lock`:

```ts
import { createApplication } from '@caffeinejs/application'
import { DistLock, DistLockBackend, DistributedLock } from '@caffeinejs/distlock'
import { Every, Schedule, ScheduledJobs } from '@caffeinejs/schedule'
import { Minute } from '@caffeinejs/std/duration'

@ScheduledJobs()
class CacheJobs {
  // Every replica has a cache of its own.
  @Every('cache.warm', 5 * Minute, { lock: false })
  async warm() {}
}

const app = createApplication()
  .install(DistributedLock(d => d.backend(DistLockBackend)))
  .install(Schedule(s => s.lock(DistLock)))
```

Every job is then locked, except those with `lock: false`. A job can still run twice, or miss a run, so make each safe to
repeat. The [locking guide](https://github.com/caffeinejs/caffeine/blob/main/schedule/docs/locking.md) shows how, and how
long a lock is kept.

## Cron expressions and timezones

An expression has five fields, such as `0 3 * * *`, six with seconds first, such as `30 0 3 * * *`, or seven with a year
last, such as `0 0 3 1 1 * 2027`. The nicknames `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight` and
`@hourly` work too, as do `L` (last), `W` (nearest weekday), `#` (nth weekday of the month) and `+` (the day of the month
and the weekday must both match). The [croner documentation](https://croner.56k.guru) has the syntax.

A `Date` in place of the expression runs the job once. A date over a second in the past does not run, unless `allowPast`
is on.

An expression or an option that is not valid, or an expression that matches no date at all (`0 0 30 2 *`, 30 February),
fails start-up.

Without a timezone, an expression is read in the local timezone of the process. Set one for every `@Cron` job and added
job with `Schedule(s => s.timezone('Europe/Lisbon'))`, or for one job with its `timezone` option:

```ts
import { Cron, ScheduledJobs } from '@caffeinejs/schedule'

@ScheduledJobs()
class NightlyJobs {
  @Cron('reports.nightly', '0 3 * * *', { timezone: 'America/New_York' })
  async nightly() {}
}
```

A timezone is a name, such as `Europe/Lisbon` or `UTC`, or an offset, such as `+02:00`. An empty string means no
timezone.

## Options

The options of `@Cron` and `Scheduler.add` are those of [croner](https://croner.56k.guru). `@Every` takes `paused`,
`maxRuns`, `startAt`, `stopAt`, `protect`, `unref`, `context` and `lock`.

| Option                | What it does                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `paused`              | The job plans no run until it is resumed. You can still trigger it.                                            |
| `protect`             | Skips a run while the one before is running. On by default. A function is called for each planned run skipped. |
| `maxRuns`             | The most planned runs, skipped ones included. Each process counts its own, from zero when it starts.           |
| `startAt`             | No run before this `Date` or ISO 8601 string.                                                                  |
| `stopAt`              | No run from this `Date` or ISO 8601 string on.                                                                 |
| `interval`            | The least time between two runs, a `Duration` in whole seconds, such as `15 * Minute`.                         |
| `timezone`            | The timezone the expression is read in.                                                                        |
| `utcOffset`           | The offset from UTC in minutes, in place of a timezone.                                                        |
| `dayOffset`           | Moves each run by a number of days, such as `-1` for the day before.                                           |
| `domAndDow`           | The day of the month and the weekday must both match.                                                          |
| `mode`                | The number of fields an expression may have.                                                                   |
| `alternativeWeekdays` | Counts weekdays from 1 for Sunday to 7 for Saturday.                                                           |
| `sloppyRanges`        | Accepts steps such as `5/15`.                                                                                  |
| `fixedTimeRule`       | Which expressions [run once when clocks change](#when-clocks-change).                                          |
| `allowPast`           | Runs a job whose date is in the past.                                                                          |
| `context`             | The [second argument](#context) of the job.                                                                    |
| `lock`                | How long the [lock](#every-replica-runs-every-job) is kept, or `false` to run in every replica.                |
| `unref`               | Lets the process exit while the job's timer is pending.                                                        |

A `protect` function must not throw: a throw crashes the process.

When `Schedule` has no lock, a job with any `lock` other than `false` is refused, at start-up or by `Scheduler.add`.

### When clocks change

What happens depends on the seconds, minutes and hours of the expression.

With one value in each, a time that does not exist runs at the end of the gap, and a repeated time runs once. In
`America/New_York`, `30 2 * * *` runs at 03:00 on 14 March 2027, the night 02:30 does not exist, and `30 1 * * *` runs
once on 7 November 2027, the night 01:30 happens twice.

With a list, a range, a step or a wildcard in one of them, a time in the gap is skipped, and a repeated time runs twice.
In `America/New_York`, `30 2,14 * * *` skips 02:30 on 14 March 2027, and `30 1,13 * * *` runs at both 01:30 on
7 November 2027.

For a list or a range that must not repeat, set `fixedTimeRule: 'no-wildcard'`, or use `UTC`.

## Intervals

`@Every` takes a whole number of seconds. It runs on multiples of the interval in UTC, whenever the process started:
`5 * Minute` runs at :00, :05 and :10, and `1 * Day` at midnight UTC.

```ts
import { Every, ScheduledJobs } from '@caffeinejs/schedule'
import { Minute } from '@caffeinejs/std/duration'

@ScheduledJobs()
class CacheJobs {
  @Every('cache.warm', 5 * Minute, { maxRuns: 10 })
  async warm() {}
}
```

A cron expression can say a number of seconds or minutes that divides 60, of hours that divides 24, or one day. For any
other interval, such as `7 * Minute`:

1. A run over a second late, or a manual trigger, skips the next run.
2. With a `startAt`, the interval counts from it.
3. A clock set back to before the application started stops the runs until the clock catches up.
4. The job's `describe()`, `getPattern()` and `match()` answer for every second. Use `nextRuns()` for the times it runs.

## Context

The `context` of a job's options is the second argument of its method, and the two types must agree:

```ts
import { Cron, type CronSettings, type RunContext, ScheduledJobs } from '@caffeinejs/schedule'

@ScheduledJobs()
class RegionJobs {
  @Cron('reports.eu', '0 3 * * *', { context: { region: 'eu' } })
  async europe(run: RunContext, { region }: { region: string }) {}

  @Cron('reports.us', '0 9 * * *', (job: CronSettings<{ region: string }>) => {
    job.context = { region: 'us' }
  })
  async america(run: RunContext, { region }: { region: string }) {}
}
```

A callback that sets the context names its type, as `CronSettings<{ region: string }>` does above. For `@Every`, use
`EverySettings`.

## Settings from the configuration

The last argument of `@Cron` and `@Every` can be a callback that reads the configuration and writes the settings. Use it
alone, to set the expression or the interval too, or after one. Name the configuration's type on its second parameter:

```ts
import { createApplication, type FeatureConfigureKit, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { Cron, Every, Schedule, ScheduledJobs } from '@caffeinejs/schedule'
import { Hour } from '@caffeinejs/std/duration'

const schema = $t.Object({
  app: $t.Object({
    digest: $t.Object({ cron: $t.String(), on: $t.Boolean() }),
    warmEvery: $t.Duration(),
  }),
})

type AppConfig = InferSchema<typeof schema>
type Kit = Pick<FeatureConfigureKit<AppConfig>, 'config'>

@ScheduledJobs()
class DigestJobs {
  @Cron('digest', (job, { config }: Kit) => {
    job.expression = config.app.digest.cron
    job.paused = !config.app.digest.on
  })
  async digest() {}

  @Cron('digest.weekly', '0 8 * * 1', (job, { config }: Kit) => {
    job.paused = !config.app.digest.on
  })
  async weekly() {}

  @Every('cache.warm', (job, { config }: Kit) => {
    job.interval = config.app.warmEvery
  })
  async warm() {}

  @Every('cache.sweep', Hour, (job, { config }: Kit) => {
    job.paused = !config.app.digest.on
  })
  async sweep() {}
}

const { config } = newConfiguration(schema)
  .source(new InlineConfigSource({ app: { digest: { cron: '0 8 * * *', on: true }, warmEvery: '5m' } }))
  .build()

await createApplication({ config }).install(Schedule()).run()
```

The callback returns nothing, so write its body in braces. It cannot be `async`.

`paused: true` turns a job off: no run is planned until you resume it, and you can still trigger it by name. Its other
settings are checked all the same.

## Handling failures

A handler receives the run and the error. A method with `@OnJobError` handles the failures of its own class's jobs. A
class with `@JobErrorHandler` is shared: attach it with `@UseJobErrorHandler` to a job or to a class, or give it to every
job with `errorHandlers`.

```ts
import { createApplication } from '@caffeinejs/application'
import { Injectable } from '@caffeinejs/di'
import {
  Cron,
  JobErrorHandler,
  OnJobError,
  type RunContext,
  Schedule,
  ScheduledJobs,
  UseJobErrorHandler,
} from '@caffeinejs/schedule'

class ErrTimeout extends Error {}
class ErrRefused extends Error {}
class ErrNoData extends Error {}

@Injectable()
class Alerts {
  async send(job: string, error: Error): Promise<void> {}
}

@JobErrorHandler([ErrTimeout, ErrRefused], [Alerts])
class AlertOnFailure {
  constructor(private readonly alerts: Alerts) {}

  async handle(run: RunContext, error: ErrTimeout | ErrRefused) {
    await this.alerts.send(run.name, error)
  }
}

@JobErrorHandler(ErrRefused)
class IgnoreRefused {
  handle(run: RunContext, error: ErrRefused) {}
}

@UseJobErrorHandler(AlertOnFailure)
@ScheduledJobs()
class ImportJobs {
  @Cron('import.orders', '0 2 * * *')
  async orders() {}

  @UseJobErrorHandler(IgnoreRefused)
  @Cron('import.prices', '0 4 * * *')
  async prices() {}

  @OnJobError(ErrNoData)
  noData(run: RunContext, error: ErrNoData) {
    throw new Error(`Job ${run.name} found no data`, { cause: error })
  }
}

await createApplication()
  .install(Schedule(s => s.timezone('Europe/Lisbon').errorHandlers(AlertOnFailure)))
  .run()
```

A failure goes to the first of these places with a handler for its class, or for a base class of it:

1. The handlers attached to the job.
2. The class's `@OnJobError` methods.
3. The handlers attached to the class.
4. The application's handlers, given to `errorHandlers`.

Within one place, the handler of the nearest class wins. Two handlers for one error class in one place fail start-up.

A handler that returns has handled the failure, and nothing is logged. A handler that throws replaces the error: pass the
first one as `cause`, or it is lost. What a handler of the job or of its class throws goes on to the application's
handlers, and what an application's handler throws is logged.

A failure that no handler takes is logged with the job's name. So is a thrown value that is not an `Error`, which reaches
no handler.

A run cut short by shutdown that fails reaches the handlers too, with `run.signal.aborted` set. So does one that lost its
lock.

A run whose lock could not be taken because the lock service failed is a failure too, `ErrScheduleLock`: the job did not
run. A run another replica has the lock for is skipped, which is no failure.

## Listing, adding and triggering jobs

Inject `Scheduler` to reach the jobs:

```ts
import { Injectable } from '@caffeinejs/di'
import { Scheduler } from '@caffeinejs/schedule'
import { Hour } from '@caffeinejs/std/duration'

async function sendReminder(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
}

@Injectable([Scheduler])
class Admin {
  constructor(private readonly scheduler: Scheduler) {}

  pause(name: string) {
    this.scheduler.jobs.get(name)?.pause()
  }

  resume(name: string) {
    this.scheduler.jobs.get(name)?.resume()
  }

  move(name: string, expression: string): Date | null {
    return this.scheduler.reschedule(name, expression).nextRun()
  }

  upcoming(name: string): Date[] | undefined {
    return this.scheduler.jobs.get(name)?.nextRuns(3)
  }

  remind() {
    // No other replica has this job, so it needs no lock.
    this.scheduler.add('reminder', new Date(Date.now() + Hour), run => sendReminder(run.signal), { lock: false })
  }

  cancelReminder(): boolean {
    return this.scheduler.remove('reminder')
  }

  async buildReportsNow(): Promise<boolean> {
    const { executed } = await this.scheduler.trigger('reports.nightly')

    return executed
  }
}
```

`jobs` maps each name to its [croner job](https://croner.56k.guru). A job that has ended stays in it until it is removed
or its name is used again. Besides `pause`, `resume` and `nextRuns`, a job has:

| Method                          | What it gives                                                               |
| ------------------------------- | --------------------------------------------------------------------------- |
| `describe()`                    | The expression in words, such as `At 03:00.`, without the job's `interval`. |
| `getPattern()`, `getOnce()`     | The expression, or the date of a job that runs once.                        |
| `match(date)`                   | Whether the expression matches a date. It ignores the job's `interval`.     |
| `nextRun()`, `msToNext()`       | The next planned time, and the milliseconds until it.                       |
| `enumerate()`                   | The planned times one by one, for a `for...of` loop. It may never end.      |
| `previousRuns(n)`               | The last `n` times the schedule had planned, whether or not the job ran.    |
| `currentRun()`, `previousRun()` | When the current or latest run started, and the latest one that ended.      |
| `runsLeft()`                    | How many planned runs `maxRuns` leaves.                                     |
| `isRunning()`, `isBusy()`       | Whether the job has a run planned, and whether it is running now.           |
| `isStopped()`                   | Whether the job is stopped for good.                                        |

To croner, a run skipped for its lock has run: `currentRun()`, `previousRun()` and `runsLeft()` count it.

A `Scheduler` is iterable, and gives each job with its name:

```ts
import type { Scheduler } from '@caffeinejs/schedule'

function printNextRuns(scheduler: Scheduler): void {
  for (const [name, job] of scheduler) {
    console.log(name, job.nextRun())
  }
}
```

`console.log` of the scheduler or of a job prints a short summary, without the job's `context`.

To check an expression before you add it, such as one a user typed, call croner's `validate`:

```ts
import { Cron as Croner } from 'croner'

const result = Croner.validate('61 * * * *')

if (!result.valid) {
  console.log(result.field, result.message)
}
```

It accepts an expression that matches no date, which `add` refuses.

`add(name, expression, run, options)` adds a job. It starts with the application, or at once when the application is
running. It throws `ErrScheduleConfiguration` when the job cannot work or its name is taken. `remove(name)` stops a job
and forgets it, and a run that has started goes on.

`reschedule(name, expression)` gives a job another expression or date, and keeps everything else: its options, its
timezone, its error handlers, a pause, and the runs `maxRuns` leaves. A job whose date has passed runs again at the new
one. An `@Every` job can be given an expression, which is read in the timezone of the application. `reschedule` throws
`ErrScheduleUnknownJob` when no job has that name, and `ErrScheduleConfiguration` when the expression cannot work. The job
then keeps its time.

It returns a new croner job and stops the one before, so take the job from `jobs` each time: `run.job` of a run in
progress is the old one too. The `currentRun()`, `previousRun()` and `interval` of the new one start over. A run in
progress goes on, and `protect` counts it for the new times too. Only this process changes, until it restarts: with
replicas, reschedule the job in each.

`trigger(name)` runs a job now, even a paused one, and waits for it. It needs a running application. `executed` is
`false`, and the job does not run, when the application is not running, the job already is, or its lock is not granted.
With `protect: false`, a running job that is not locked is triggered again.

`trigger` rejects with `ErrScheduleUnknownJob` when no job has that name. It also rejects when the job fails, even when a
handler took the failure.

Use `trigger`, not the job's own `trigger()`. The job's own runs beside one in progress, and after shutdown, `remove` or
`reschedule`, and it resolves when the job fails.

## Events and metrics

`scheduler.events` emits `run` each time a run ends or is skipped:

```ts
import { Injectable, type OnBootstrap } from '@caffeinejs/di'
import { Scheduler } from '@caffeinejs/schedule'

@Injectable([Scheduler])
class RunLog implements OnBootstrap {
  constructor(private readonly scheduler: Scheduler) {}

  onBootstrap(): void {
    this.scheduler.events.on('run', ({ name, outcome, duration, error }) => {
      console.log(name, outcome, duration, error)
    })
  }
}
```

`outcome` is one of these:

| Outcome    | What happened                                                                                              |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| `executed` | The job ran.                                                                                               |
| `skipped`  | The lock was not granted, as a rule because another replica has it.                                        |
| `failed`   | The job threw, or its lock could not be taken. `error` is the failure, also when a handler has handled it. |

`duration` is how long the job took, in milliseconds, and is missing when it did not start. A run due while the one before
it is still running in the same process emits nothing: pass a function as `protect` to hear of it.

`instrumentSchedule` records the same runs as OpenTelemetry metrics, for every application in the process. It needs
`@opentelemetry/api`:

```ts
import { instrumentSchedule } from '@caffeinejs/schedule/otel'

const stop = instrumentSchedule()
```

| Metric                  | Type      | Unit    | What it records                                 |
| ----------------------- | --------- | ------- | ----------------------------------------------- |
| `schedule.runs`         | Counter   | `{run}` | Runs, skipped ones included.                    |
| `schedule.run.duration` | Histogram | `s`     | How long a job took. Nothing for a skipped run. |

Both have the attributes `schedule.job`, the job's name, and `schedule.outcome`. A job added at run time under a name of
its own each time, such as one with an ID in it, makes a new series each time.

With replicas, add up `executed` over all of them to see that a job still runs: each replica alone skips most runs.

## How runs behave

1. A job never overlaps itself, unless `protect` is `false` and it is not locked. A run due while the one before it is still running is
   skipped.
2. A run that is late, such as after the process was busy or the machine slept, happens once, however many were due.
3. Runs missed while the process is down are not made up.
4. A run that fails goes to the [error handlers](#handling-failures), and the schedule goes on.
5. A job past its `stopAt` or its year runs no more, and does not fail start-up.

For work that must survive a failure or a restart, use a queue, such as [`@caffeinejs/bullmq`](https://github.com/caffeinejs/caffeine/tree/main/bullmq#readme).

## Shutdown

Once the application begins to close, it skips the runs of [locked](#every-replica-runs-every-job) jobs that come due,
so that another replica takes them. Other jobs start until the requests in flight have finished, or the shutdown budget
is spent. Running jobs are waited for, and `run.signal` aborts 2 seconds before the budget ends, or at once when less is
left. A job that ignores its signal is left behind after those 2 seconds.

Without a budget, `.shutdown(s => s.shutdownTimeout(0))`, jobs are waited for and never aborted.

Pass `run.signal` to what a job calls, so that the call ends when the signal aborts.

## Job classes are singletons

A class with jobs is a singleton, and any other lifetime fails start-up. For a new object on each run, inject a provider
and ask it inside the method:

```ts
import { $i, Injectable, Lifetime, type Provider, Scopes } from '@caffeinejs/di'
import { Cron, ScheduledJobs } from '@caffeinejs/schedule'

@Injectable()
@Lifetime(Scopes.TRANSIENT)
class ReportBuilder {
  async build(): Promise<void> {}
}

@ScheduledJobs([$i.provide(ReportBuilder)])
class BuilderJobs {
  constructor(private readonly builders: Provider<ReportBuilder>) {}

  @Cron('reports.weekly', '0 4 * * 1')
  async weekly() {
    await this.builders.get().build()
  }
}
```

## License

[MIT](LICENSE)
