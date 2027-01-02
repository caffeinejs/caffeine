# Run each job in one replica

This guide shows how to make the replicas of an application share its scheduled jobs, so that each run happens in one of
them. It assumes an application with jobs, as in the [README](../README.md), and a store all replicas reach, such as
Redis.

## Before you start: jobs must be safe to repeat

A lock makes a second run rare. It does not make it impossible, and a run can also be missed:

1. A run can happen twice when a replica loses its lock in the middle of one, or when its clock is off by more than the
   [hold](#how-long-the-lock-is-kept).
2. A run is missed when no replica is up at its time, or when the lock store is down. Nothing makes up for it later.

So write each job so that a second run does no harm. Take the work from what the data says is due, not from the time:

```ts
import { Injectable } from '@caffeinejs/di'
import { Cron, type RunContext, ScheduledJobs } from '@caffeinejs/schedule'

@Injectable()
class Invoices {
  async unsent(): Promise<string[]> {
    return []
  }

  /** Marks the invoice as sent in the same step, and does nothing to one that already is. */
  async send(id: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
  }
}

@ScheduledJobs([Invoices])
class InvoiceJobs {
  constructor(private readonly invoices: Invoices) {}

  @Cron('invoices.send', '0 6 * * *')
  async send({ signal }: RunContext) {
    for (const id of await this.invoices.unsent()) {
      await this.invoices.send(id, signal)
    }
  }
}
```

A second run finds nothing to send, and the run after a missed one sends what was left.

For work that must be retried or must survive an outage, use a queue, such as
[`@caffeinejs/bullmq`](https://github.com/caffeinejs/caffeine/tree/main/bullmq#readme).

## Turn it on

1. Install a lock service. This one is [`@caffeinejs/distlock`](https://github.com/caffeinejs/caffeine/tree/main/distlock#readme)
   on Redis:

   ```sh
   npm install -E @caffeinejs/distlock @redis/client
   ```

2. Look for jobs that every replica needs, such as one that warms a cache in memory or cleans a local directory, and
   give each `lock: false`. Do the same for a job that only one replica adds, with `Scheduler.add`, such as a reminder
   for one user. With a lock, it misses its only run when another replica has just run a job of that name, or when the
   store is down. Every other job is locked in the next step.

3. Give `Schedule` the key of the lock service:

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

   await app.run()
   ```

   The [distlock guide](https://github.com/caffeinejs/caffeine/blob/main/distlock/docs/distributed-locks.md#install) shows
   how to bind `DistLockBackend` to a Redis client. For a named lock service, pass `IDistLock('reports')`.

The application does not start when nothing is bound under the key. Nor does it when a job has lock options, other than
`lock: false`, and `Schedule` has no `.lock(...)`. An application that runs alone, such as one on a developer's machine,
needs no store: keep `.lock(DistLock)`, and give `DistributedLock` a `new MemoryLockBackend()` from
`@caffeinejs/distlock/backend/memory`.

The key of a job's lock is `schedule:` and the job's name, such as `schedule:invoices.send`. Two consequences:

1. Applications that share a store and have a job of the same name take each other's lock. Give each its own key prefix,
   such as `new RedisLockBackend(client, { prefix: 'shop:' })`.
2. A lock that your code takes under the job's name alone does not affect the job. To keep code from running beside the
   job, take the key of the job: `locks.withLock('schedule:invoices.send', ...)`. Inside the job itself, that would wait
   for a lock the job already has.

## How long the lock is kept

When a run is due, each replica tries once to take the lock. One gets it and runs the job, and the others skip the run.
The lock is renewed for as long as the job runs, so a long job needs no setting. Two times decide what happens around it:

| Option | What it is                                                                                               | Default                                                           |
| ------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `hold` | The least time the lock is kept, from the start of the run. A replica that comes late finds it and skips | 30 seconds, or half the time to the next run when that is shorter |
| `ttl`  | How long the lock stays after the process that has it crashes                                            | That of the lock service, 30 seconds in `distlock`                |

Set them for every job, or for one:

```ts
import { DistLock } from '@caffeinejs/distlock'
import { Cron, Every, Schedule, ScheduledJobs } from '@caffeinejs/schedule'
import { Minute } from '@caffeinejs/std/duration'

Schedule(s => s.lock(DistLock, { hold: 1 * Minute }))

@ScheduledJobs()
class PriceJobs {
  @Every('prices.refresh', 15 * Minute, { lock: { hold: 5 * Minute } })
  async refresh() {}

  @Cron('prices.import', '0 2 * * *', { lock: { ttl: 2 * Minute } })
  async import() {}
}
```

### Choose a hold

The hold absorbs the difference between the clocks of the replicas. Take a job due at 03:00 that ends within a second:

| Hold       | A replica 2 seconds late | A replica 45 seconds late |
| ---------- | ------------------------ | ------------------------- |
| `0`        | Runs it again            | Runs it again             |
| 30 seconds | Skips it                 | Runs it again             |
| 1 minute   | Skips it                 | Skips it                  |

A job that runs longer than its hold gives the lock back as it ends.

The default does not block the next run the schedule has: a job due every 10 seconds is held for 5. A hold you set is used
as it is.
Keep it below the time between two runs, or it blocks the next one: with `hold: 90 * Second`, a job due every minute runs
every second minute.

A failed run keeps its hold too, so that another replica does not repeat it at once.

### Choose a ttl

Raise `ttl` when the process can stand still for longer, such as during a long computation: a process that cannot renew
its lock within the `ttl` loses it. The cost is that after a crash the job waits longer: with `ttl: 2 * Minute`, the runs
due in the two minutes after it are skipped.

## Trigger a locked job

`scheduler.trigger(name)` takes the lock as a planned run does. It resolves to `{ executed: false }` when the lock is
not granted: another replica is running the job, a run that has ended still has its hold, or this replica is shutting
down. A trigger at 03:00:10 does not run a job that ran at 03:00 and has the default hold.

Give a job that code triggers, such as a sync on each webhook, `lock: { hold: 0 }`. A trigger then runs as soon as the
run before it has ended. In return, a replica that is late can repeat a planned run of that job.

A trigger shortly before a planned run does not block it by default. With a hold you set, it can. A job with a least
time between two runs is different. It has `interval` in its options, or an `@Every`
[interval no cron expression can say](../README.md#intervals), such as 45 seconds. There a trigger counts as a run, even
when its lock is not granted, and that replica skips the next planned run if the interval is not over by then.

## When the store is down

The job does not run, and the run fails with `ErrScheduleLock`, whose `cause` is the error of the lock service. It goes to
the [error handlers](../README.md#handling-failures) like any failure, once in each replica, and is logged when none takes
it. To be told about a missed nightly job:

```ts
import { ErrScheduleLock, JobErrorHandler, type RunContext } from '@caffeinejs/schedule'

@JobErrorHandler(ErrScheduleLock)
class ReportMissedRun {
  handle(run: RunContext, error: ErrScheduleLock) {
    console.error(`${run.name} did not run`, error.cause)
  }
}
```

Attach it with `Schedule(s => s.lock(DistLock).errorHandlers(ReportMissedRun))`. The next run tries again.

## When a lock is lost

A replica that cannot renew its lock in time, or finds that another holder has it, aborts `run.signal`. Its `reason` says
why, `ErrLockLost` with `distlock`. Another replica can start the job from then on, so pass the signal to what the job
calls.

## Fence the writes of a job

The signal comes too late for a process that stood still for longer than its `ttl`, such as one on a machine that was
suspended. When it goes on, it can write before it learns that its lock is gone. By then another replica may have run
the job, and the late write replaces a newer one.

`run.fencingToken` lets the database refuse that late write. It is a number that grows with each run that takes the job's
lock. Add a column for it, with a default, because a row where it is `NULL` refuses every write:

```sql
ALTER TABLE stock ADD COLUMN fence bigint NOT NULL DEFAULT 0
```

Send the number with each write, and have the database compare and write in one step. `Pool` is the application's own
PostgreSQL pool, bound in the container:

```ts
import { Cron, type RunContext, ScheduledJobs } from '@caffeinejs/schedule'
import { Pool } from 'pg'

@ScheduledJobs([Pool])
class StockJobs {
  constructor(private readonly pool: Pool) {}

  @Cron('stock.count', '0 4 * * *')
  async count({ fencingToken }: RunContext) {
    const sql = 'UPDATE stock SET qty = $1, fence = $2 WHERE sku = $3 AND fence <= $2'
    const { rowCount } = await this.pool.query(sql, [12, fencingToken, 'mug'])

    if (rowCount === 0) {
      throw new Error('the stock was not updated')
    }
  }
}
```

A late write is refused once the database has accepted a higher number: it changes no row. One that lands before that is
accepted.

Three limits:

1. Fence only data that one job writes. The numbers of two jobs cannot be compared, so one job can be refused while it
   still has its lock.
2. A run has no token when it takes no lock, or when its lock service has none. This write then changes no row, so do not
   fence a job with `lock: false`, or the jobs of an application without `.lock(...)`.
3. A new `MemoryLockBackend`, as after a restart, starts again at 1. A database that kept a higher number then refuses
   the writes.

The [distlock guide](https://github.com/caffeinejs/caffeine/blob/main/distlock/docs/distributed-locks.md#what-a-lease-does-not-promise)
says when Redis and PostgreSQL can hand a number out again, which lets a late write through.

## Limits

1. The hold lives in the process that ran the job. When the application closes, the lock is given back at once, and after
   a crash it lasts for its `ttl`. A replica that is also late can then repeat the run.
2. A job still running when the shutdown budget ends is left behind, and its lock is given back.
3. A replica that is shutting down skips the locked jobs that come due, and refuses a trigger of one, so that another
   replica takes the planned runs. When no other is up, such a run is missed.
4. A shutdown whose budget is already spent can start a job that was waiting for its lock with `run.signal` aborted.
5. A job that never ends keeps its lock for as long as its process lives, and no replica runs it.
6. `interval` in the options of `@Cron` counts from the start of each process. Two replicas then run the job at different
   times, and the lock does not see them meet. Give the job a `startAt`, the same in every replica. `@Every` needs none.
7. A hold longer than about 24.8 days ends after that time.
8. A job with no next run, such as one at a date, is held for 30 seconds by default. When you add it again under the same
   name, or reschedule it, for a time within them, that run is skipped. Give such a job a shorter `hold`, or a name of its
   own each time.
9. `scheduler.reschedule(...)` changes the job in one replica. The others keep the old time, and the job runs at both
   until you reschedule it in each. A new time within the hold of the last run is skipped.
