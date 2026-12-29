# @caffeinejs/schedule

Runs methods of a CaffeineJS application on a cron expression or at a fixed interval.

```sh
npm install -E @caffeinejs/schedule
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Quick start

Install `Schedule(...)`, mark the methods with `@Cron` or `@Every`, and run the application:

```ts
import { createApplication } from '@caffeinejs/application'
import { Injectable } from '@caffeinejs/di'
import { Cron, Every, Schedule, type ScheduledRun } from '@caffeinejs/schedule'
import { Minute } from '@caffeinejs/std/duration'

@Injectable()
class Reports {
  async build({ signal }: { signal: AbortSignal }): Promise<void> {
    signal.throwIfAborted()
  }
}

@Injectable([Reports])
class ReportJobs {
  constructor(private readonly reports: Reports) {}

  @Cron('reports.nightly', '0 3 * * *')
  async nightly(run: ScheduledRun) {
    await this.reports.build({ signal: run.signal })
  }

  @Every('cache.warm', 5 * Minute)
  async warm() {}
}

const app = createApplication().install(Schedule(s => s.timezone('Europe/Lisbon')))

await app.run()
```

Every job has a name, unique in the application. It names the job in logs and when you trigger it.

Jobs start during `app.run()`. Features start in the order they are installed, so install `Schedule(...)` after the
features its jobs use.

## Every replica runs every job

Each process of the application runs its own schedule. With three replicas, a nightly job runs three times. Run the jobs
in one process, or make each job safe to repeat.

## Cron expressions and timezones

An expression has five fields, such as `0 3 * * *`, or six with seconds first, such as `30 0 3 * * *`. An expression
that is not valid, or that matches no future date (`0 0 30 2 *`, 30 February), fails start-up.

Without a timezone, an expression is read in the local timezone of the process. Set one for every job with
`Schedule(s => s.timezone('Europe/Lisbon'))`, or for one job with its `timezone` option:

```ts
@Cron('reports.nightly', '0 3 * * *', { timezone: 'America/New_York' })
async nightly() {}
```

A timezone is a name, such as `Europe/Lisbon` or `UTC`. An offset, such as `+02:00`, is refused.

### When clocks change

What happens depends on the seconds, minutes and hours of the expression.

With one value in each, a time that does not exist runs at the end of the gap, and a repeated time runs once. In
`America/New_York`, `30 2 * * *` runs at 03:00 on 14 March 2027, the night 02:30 does not exist, and `30 1 * * *` runs
once on 7 November 2027, the night 01:30 happens twice.

With a list, a range, a step or a wildcard in one of them, a time in the gap is skipped, and a repeated time runs twice.
In `America/New_York`, `30 2,14 * * *` skips 02:30 on 14 March 2027, and `30 1,13 * * *` runs at both 01:30 on
7 November 2027.

Use `UTC` for a job that must not repeat.

## Intervals

`@Every` runs on every multiple of its interval since 1 January 1970 UTC, whenever the process started: `5 * Minute` runs
at :00, :05 and :10, and `1 * Day` at midnight UTC.

## Settings from the configuration

The expression, the interval, the timezone and `enabled` each take a value, or a function that reads it from the
configuration. Name the configuration's type on the function's parameter:

```ts
import { createApplication, type FeatureConfigureKit, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { Injectable } from '@caffeinejs/di'
import { Cron, Every, Schedule } from '@caffeinejs/schedule'

const schema = $t.Object({
  app: $t.Object({
    digest: $t.Object({ cron: $t.String(), on: $t.Boolean() }),
    warmEvery: $t.Duration(),
  }),
})

type AppConfig = InferSchema<typeof schema>
type Kit = Pick<FeatureConfigureKit<AppConfig>, 'config'>

@Injectable()
class DigestJobs {
  @Cron('digest', ({ config }: Kit) => config.app.digest.cron, { enabled: ({ config }: Kit) => config.app.digest.on })
  async digest() {}

  @Every('cache.warm', ({ config }: Kit) => config.app.warmEvery)
  async warm() {}
}

const { config } = newConfiguration(schema)
  .source(new InlineConfigSource({ app: { digest: { cron: '0 8 * * *', on: true }, warmEvery: '5m' } }))
  .build()

await createApplication({ config }).install(Schedule()).run()
```

`enabled: false` turns a job off: no run is planned, and you can still trigger it by name. Its other settings are checked
all the same.

## How runs behave

- A job never overlaps itself. A run due while the one before it is still running is skipped.
- A run that is late, such as after the process was busy or the machine slept, happens once, however many were due.
- Runs missed while the process is down are not made up.
- A run that fails is logged with the job's name, and the schedule goes on.

For work that must survive a failure or a restart, use a queue, such as [`@caffeinejs/bullmq`](https://github.com/caffeinejs/caffeine/tree/main/bullmq#readme).

## Shutdown

When the application closes, no more runs are planned once the requests in flight have finished, or the shutdown budget is
spent. Running jobs are waited for, and `run.signal` aborts 2 seconds before the budget ends, or at once when less is
left. A job that ignores its signal is left behind after those 2 seconds.

Without a budget, `.shutdown(s => s.shutdownTimeout(0))`, jobs are waited for and never aborted.

Pass `run.signal` to what a job calls, so that the call ends when the signal aborts.

## Listing and triggering jobs

Inject `Scheduler` to list the jobs, or to run one now:

```ts
import { Injectable } from '@caffeinejs/di'
import { Scheduler } from '@caffeinejs/schedule'

@Injectable([Scheduler])
class Admin {
  constructor(private readonly scheduler: Scheduler) {}

  list() {
    return this.scheduler.jobs()
  }

  async buildReportsNow(): Promise<boolean> {
    const { executed } = await this.scheduler.trigger('reports.nightly')

    return executed
  }
}
```

`jobs()` gives each job's `name` and `nextRun`. `nextRun` is `undefined` when no run is planned: before the application
runs, for a job that is turned off, and once the scheduler has stopped.

`trigger(name)` runs a job, even one that is turned off, and waits for it. `executed` is `false`, and the job does not
run, when it is already running or the scheduler has stopped.

`trigger` rejects with `ErrScheduleUnknownJob` when no job has that name. It also rejects when the job fails, with what
the job threw. That failure is logged too, so a caller that logs what it catches writes it twice.

## Job classes are singletons

A class with jobs is a singleton, and any other lifetime fails start-up. For a new object on each run, inject a provider
and ask it inside the method:

```ts
import { $i, Injectable, Lifetime, type Provider, Scopes } from '@caffeinejs/di'
import { Cron } from '@caffeinejs/schedule'

@Injectable()
@Lifetime(Scopes.TRANSIENT)
class ReportBuilder {
  async build(): Promise<void> {}
}

@Injectable([$i.provide(ReportBuilder)])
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
