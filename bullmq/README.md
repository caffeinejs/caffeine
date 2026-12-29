# @caffeinejs/bullmq

Run [BullMQ](https://docs.bullmq.io) queues in a CaffeineJS application: typed jobs, processors built by the container, and
workers that start and stop with the application.

BullMQ does the queueing. This package connects it to Caffeine and adds types. What you inject is BullMQ's own `Queue`,
`Worker` and `FlowProducer`, and options keep BullMQ's names and units.

## Install

```sh
npm install -E @caffeinejs/bullmq bullmq ioredis
```

| For                | Install also              |
| ------------------ | ------------------------- |
| Redis or Valkey    | `ioredis`                 |
| PostgreSQL         | `pg` instead of `ioredis` |
| Traces and metrics | `@opentelemetry/api`      |

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Declare a queue

A contract names the queue and its jobs, once, for the code that adds them and the code that runs them.

```ts
import { job, queue } from '@caffeinejs/bullmq'

export const Emails = queue('emails', {
  welcome: job<{ userID: string }>(),
  digest: job<{ day: string }, number>(),
})
```

The first type is the job's data and the second is its result. BullMQ stores both as JSON, so a type that JSON does not
carry back, such as a `Date`, does not compile.

A contract can also declare the queue's custom events, as a third argument: see [Custom events](#custom-events).

## Install the feature

```ts
import { createApplication } from '@caffeinejs/application'
import { BullMQ } from '@caffeinejs/bullmq'

const app = createApplication().install(
  BullMQ(b => b.connection({ host: 'localhost' }).queue(Emails, { defaultJobOptions: { attempts: 3 } })),
)
await app.run()
```

Register each contract with `queue(...)`. A processor whose queue is not registered fails start-up.

`run()` starts the workers. An application only readied with `bootstrap()` can add jobs and runs none.

## Add a job

```ts
import { IQueue } from '@caffeinejs/bullmq'
import { Injectable } from '@caffeinejs/di'

@Injectable([IQueue(Emails)])
export class Signup {
  constructor(private readonly emails: IQueue<typeof Emails>) {}

  async complete(userID: string) {
    await this.emails.add('welcome', { userID }, { delay: 1000 })
  }
}
```

Each key and the type of its parameter share one name: `IQueue(Emails)` in the list, `IQueue<typeof Emails>` in the
constructor.

A wrong job name, or the data of another job, does not compile. The same holds for `addBulk` and `upsertJobScheduler`.

## Process jobs

One class processes one queue, with one method per job.

```ts
import { JobHandler, type JobOf, OnWorkerEvent, QueueProcessor } from '@caffeinejs/bullmq'
import type { Job } from 'bullmq'

@QueueProcessor(Emails, [Mailer], { worker: { concurrency: 10 } })
export class EmailProcessor {
  constructor(private readonly mailer: Mailer) {}

  @JobHandler(Emails.jobs.welcome)
  async welcome(job: JobOf<typeof Emails.jobs.welcome>, _token?: string, signal?: AbortSignal) {
    await this.mailer.welcome(job.data.userID, { signal })
  }

  @JobHandler(Emails.jobs.digest)
  digest(job: JobOf<typeof Emails.jobs.digest>): Promise<number> {
    return this.mailer.digest(job.data.day)
  }

  @OnWorkerEvent('failed')
  failed(job: Job | undefined, error: Error) {
    console.error(job?.id, error)
  }
}
```

Constructor dependencies come second and options last. Leave out what the class does not need.

A start-up error tells you about a job without a handler, and about a second processor of the same queue.

To read the options from the configuration, pass a function instead of the object and name the configuration's type:

```ts
import type { FeatureConfigureKit } from '@caffeinejs/application'

@QueueProcessor(Emails, (options, { config }: Pick<FeatureConfigureKit<AppConfig>, 'config'>) => {
  options.worker = { concurrency: config.emails.concurrency }
})
```

### Without a class

```ts
b.queue(Emails).worker(Emails, {
  welcome: job => sendWelcome(job.data.userID),
  digest: job => sendDigest(job.data.day),
})
```

To run jobs in a process or a thread of their own, pass a file. It is a
[sandboxed processor](https://docs.bullmq.io/guide/workers/sandboxed-processors), which BullMQ runs by itself:

```ts
b.queue(Media).worker(Media, new URL('./media.js', import.meta.url), { useWorkerThreads: true })
```

A file gets no schema check, no `around`, no `@OnJobError`, no `notRetryable` and no abort when the application stops.

### Limit a queue across processes

A worker's `concurrency` limits that worker only. To limit how many jobs of a queue run at once across every worker of
every process, set BullMQ's [global concurrency](https://docs.bullmq.io/guide/queues/global-concurrency) at start-up:

```ts
import { IQueue } from '@caffeinejs/bullmq'
import { Injectable, type OnBootstrap } from '@caffeinejs/di'

@Injectable([IQueue(Emails)])
export class EmailLimits implements OnBootstrap {
  constructor(private readonly emails: IQueue<typeof Emails>) {}

  async onBootstrap() {
    await this.emails.setGlobalConcurrency(5)
  }
}
```

- `onBootstrap` finishes before the application's workers start. Start-up waits while the store does not answer.
- The store keeps the limit, and every process shares it: the last value set wins. Deleting the class does not remove the
  limit, `removeGlobalConcurrency()` does.
- To limit the rate too, call `setGlobalRateLimit(max, duration)` in the same method, with the duration in milliseconds.

### One instance per job

A processor is a singleton by default. Make it transient for something that must open and close with each job:

```ts
@QueueProcessor(Invoices, [Connection])
@Lifetime(Scopes.TRANSIENT)
export class InvoiceProcessor {
  constructor(private readonly connection: Connection) {}

  @JobHandler(Invoices.jobs.issue)
  async issue(job: JobOf<typeof Invoices.jobs.issue>) {
    await this.connection.save(job.data)
  }

  async onDestroy() {
    await this.connection.close()
  }
}
```

- Commit in the handler, not in `onDestroy`. An `onDestroy` that fails is logged, and the job keeps its outcome.
- The processor owns its connection. A transient service it injects gets another one, which nobody closes: pass yours to its
  methods instead.
- Each `@OnWorkerEvent` call builds and destroys an instance of its own, and so opens a connection of its own; it never
  sees the job's instance. `@OnJobError` runs on the job's instance. Keep a processor with event methods a singleton.
- A request-scoped or a refreshable processor fails start-up. A request-scoped service throws `ErrOutOfScope` inside a
  handler, because a job has no HTTP request. For one instance per job shared with other components, use the
  [job scope](#share-one-instance-in-a-job).

### Share one instance in a job

A transient dependency gets a new instance at each injection point. For something the processor and the services it calls
must share within one job, such as a transaction or the job's tenant, mark it `@JobScoped()`:

```ts
import { IJob, JobHandler, type JobOf, JobScoped, QueueProcessor } from '@caffeinejs/bullmq'
import { Injectable } from '@caffeinejs/di'

@Injectable([IJob(), Connection])
@JobScoped()
export class UnitOfWork {
  constructor(
    private readonly job: IJob,
    readonly connection: Connection,
  ) {}

  commit() {
    return this.connection.commit(this.job.id)
  }

  async onDestroy() {
    await this.connection.close()
  }
}

@Injectable([UnitOfWork])
@JobScoped()
export class InvoiceRepository {
  constructor(private readonly unit: UnitOfWork) {}

  save(data: InvoiceData) {
    return this.unit.connection.save(data)
  }
}

@QueueProcessor(Invoices, [UnitOfWork, InvoiceRepository])
@JobScoped()
export class InvoiceProcessor {
  constructor(
    private readonly unit: UnitOfWork,
    private readonly invoices: InvoiceRepository,
  ) {}

  @JobHandler(Invoices.jobs.issue)
  async issue(job: JobOf<typeof Invoices.jobs.issue>) {
    await this.invoices.save(job.data)
    await this.unit.commit()
  }
}
```

The processor and the repository get the same `UnitOfWork`. `@JobScoped()` is the short form of `@Lifetime(JobScope)`, and a
binding made by hand takes `.lifetime(JobScope)`.

`IJob()` injects the job being run. Resolving it, or a job-scoped component, outside a job throws `ErrOutOfScope`.

- Read `job.data` in a method the handler calls, not in a constructor. The processor and what it injects are built before
  the job's data is [checked](#check-a-jobs-data), so a constructor sees the data as it was stored, and runs for a job the
  check then refuses.
- The `onDestroy` of what the job built runs when the job ends, last built first, before the job's result is recorded. An
  `onDestroy` that fails is logged, and the job keeps its outcome.
- Each attempt of a retried job gets a scope of its own.
- A job starts with an empty execution context: it does not see what the code that started the application stored in its
  own.
- A singleton cannot inject a job-scoped component directly: start-up fails. It takes one with `$i.provide(...)` and calls
  `.get()` inside the job.
- A job-scoped processor cannot declare `@OnWorkerEvent` methods: start-up refuses it.
- An event method cannot rely on a job. Keep a class with event methods a singleton, and do not inject a job-scoped
  component into it directly.
- The job scope needs a context storage, which Node.js has by default. Without one, a job-scoped component fails start-up.
- A sandboxed file worker runs outside the scope.

## Check a job's data

Types cannot check a job that another version of the application added. Give the job a schema, from `$t` or from any
[Standard Schema](https://standardschema.dev) library, and the worker checks the data before the handler runs:

```ts
import { z } from 'zod'

export const Media = queue('media', {
  resize: job({ data: z.object({ url: z.url(), width: z.number() }) }),
})
```

- `add()` does not run the schema.
- Name the job's result next to the schema's type: `job<typeof Resize, number>({ data: Resize })`.
- Data the schema refuses fails the job with `ErrBullMQInvalidJobData`. It uses its attempts like any other failure, because
  a retry can reach a worker of a newer version, whose schema accepts the data. When no retry can help, fail the job at
  once with `b.notRetryable(ErrBullMQInvalidJobData)`.
- The handler gets what the schema returned. It may have dropped a key it does not declare or trimmed a text, and a `$t`
  schema reads `'12'` as the number its type asks for.
- The type may not change. A transform, a codec or a default that gives the result another type does not compile.

## Handle errors

BullMQ runs a job once unless `attempts` is set. See [retries and backoff](https://docs.bullmq.io/guide/retrying-failing-jobs).

Name the errors that a retry cannot fix, for every queue or for one processor:

```ts
b.notRetryable(ErrMailboxMissing)

@QueueProcessor(Emails, { notRetryable: [ErrMailboxMissing] })
```

To decide per error, add an error method to the processor. This one runs the job later, without using an attempt:

```ts
import { OnJobError } from '@caffeinejs/bullmq'
import { DelayedError, type Job } from 'bullmq'

@OnJobError(ErrRateLimited)
async later(job: Job, error: ErrRateLimited, token?: string) {
  await job.moveToDelayed(Date.now() + error.retryAfter, token)
  throw new DelayedError()
}
```

- The method of the nearest error class runs.
- If it returns, the job fails with the original error. If it throws, that error replaces the original.
- It cannot complete the job.
- It also runs for a job the contract does not declare, and for data the schema refuses.

To run code around every job, use `around`. The first one you add is the outermost:

```ts
b.around(next => async (job, token, signal) => {
  const started = performance.now()
  try {
    return await next(job, token, signal)
  } finally {
    metrics.record(job.name, performance.now() - started)
  }
})
```

### Jobs the contract does not declare

A worker takes every job of its queue, whatever its name. One the contract does not declare fails with
`ErrBullMQUnknownJob`, and with BullMQ's default of one attempt it fails for good. A sandboxed file is not checked: it
receives the job.

**During a deployment**, a worker of the old version can take a job that only the new one knows. Deploy the workers before
the code that adds the job. Or put such jobs back for a newer worker, for a limited number of times:

```ts
import { ErrBullMQUnknownJob, OnJobError } from '@caffeinejs/bullmq'
import { DelayedError, type Job } from 'bullmq'

@OnJobError(ErrBullMQUnknownJob)
async unknown(job: Job, _error: ErrBullMQUnknownJob, token?: string) {
  if (job.attemptsStarted <= 20) {
    await job.moveToDelayed(Date.now() + 30_000, token)
    throw new DelayedError()
  }
}
```

This uses no attempt. After 20 times, 10 minutes here, the job fails. The method helps only once the workers being replaced
have it, so add it before the deployment that needs it.

**On a queue another system also adds jobs to**, take the other names before they reach the processor:

```ts
b.around(
  next => async (job, token, signal) =>
    job.queueName !== Emails.name || Object.hasOwn(Emails.jobs, job.name)
      ? next(job, token, signal)
      : handleForeign(job),
)
```

The job completes with what `handleForeign` returns. `around` wraps every queue of the instance, hence the check on
`queueName`.

## Listen to queue events

`@OnWorkerEvent` runs only in the process that ran the job. `@QueueEventsHandler` hears every process, and **every running
instance of the application receives every event**:

```ts
import { OnQueueEvent, QueueEventsHandler } from '@caffeinejs/bullmq'

@QueueEventsHandler(Emails, [Audit], { queueEvents: { lastEventId: '0' } })
export class EmailEvents {
  constructor(private readonly audit: Audit) {}

  @OnQueueEvent('completed')
  completed({ jobId }: { jobId: string }) {
    return this.audit.record(jobId)
  }
}
```

- `@OnWorkerEvent('failed')` fires on every failed attempt. `@OnQueueEvent('failed')` fires once, when no attempt is left.
- Each class listens on a BullMQ `QueueEvents` of its own, one connection each.
- Queue events start when the listener has connected, shortly after the application runs. To read from an earlier point,
  set `lastEventId` in the class's `queueEvents`, as above.
- `queueEvents` on `b.queue(...)` sets the options of every `QueueEvents` of the queue, the one `IQueueEvents(...)` gives
  included. A class's own options win.
- To read a class's options from the configuration, pass a function instead of the object, as for `@QueueProcessor`.
- The class is a singleton. `@Lifetime(Scopes.TRANSIENT)` gives each event an instance of its own, and any other lifetime
  fails start-up.
- An error in an event method is logged.

### Custom events

Declare an event on the contract, publish it with the queue's events producer, and listen to it like BullMQ's own:

```ts
import { event, IQueueEventsProducer, job, OnQueueEvent, queue, QueueEventsHandler } from '@caffeinejs/bullmq'
import { Injectable } from '@caffeinejs/di'

export const Emails = queue(
  'emails',
  { welcome: job<{ userID: string }>() },
  { events: { sent: event<{ to: string }>() } },
)

@Injectable([IQueueEventsProducer(Emails)])
export class Mailer {
  constructor(private readonly events: IQueueEventsProducer<typeof Emails>) {}

  async sent(to: string) {
    await this.events.publishEvent({ eventName: 'sent', to })
  }
}

@QueueEventsHandler(Emails)
export class SentEvents {
  @OnQueueEvent(Emails.events.sent)
  sent({ to }: { to: string }, id: string) {
    // ...
  }
}
```

- Every field is a required string: the store keeps each one as text. A field named `event` or `eventName` does not
  compile, nor does an event named like one of BullMQ's, such as `completed`.
- Every listener of the queue that is already reading its events hears it, in every running instance of the
  application, while the event is still in the stream. A listener that connects later misses it, unless its
  `lastEventId` replays the stream; one that falls behind misses what the stream has trimmed meanwhile.
- On Redis, each publish trims the queue's events stream, which job events share, to about `maxEvents` entries: 1000
  unless `publishEvent`'s second argument says otherwise. PostgreSQL ignores it.
- The producer opens its connection when first injected. The container closes it.

## Wait for a job

```ts
import { IQueue, IQueueEvents } from '@caffeinejs/bullmq'
import { Injectable } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'

@Injectable([IQueue(Reports), IQueueEvents(Reports)])
export class ReportBuilder {
  constructor(
    private readonly reports: IQueue<typeof Reports>,
    private readonly events: IQueueEvents,
  ) {}

  async build(id: number) {
    const added = await this.reports.add('build', { id })

    return added.waitUntilFinished(this.events, 30 * Second)
  }
}
```

- Give `waitUntilFinished` a `ttl`. Closing the application ends no wait.
- The `QueueEvents` opens its connection when first injected, also where no worker starts. The container closes it.
- A `lastEventId` on `b.queue(...)` makes this object replay from there too, and a wait on a reused job ID can end with
  the earlier job's result. Set `lastEventId` on the class instead.
- More than 10 waits at once on one queue object make Node print `MaxListenersExceededWarning`: each wait adds a listener
  to the queue. To allow up to 50, call `this.reports.setMaxListeners(50)` in the constructor.

## Add a flow

```ts
import { flow, IFlowProducer } from '@caffeinejs/bullmq'
import { Injectable } from '@caffeinejs/di'

@Injectable([IFlowProducer()])
export class AlbumPublisher {
  constructor(private readonly flows: IFlowProducer) {}

  async publish(albumID: string, url: string) {
    await this.flows.add(
      flow(Albums.jobs.publish, { albumID }, { children: [flow(Media.jobs.resize, { url, width: 200 })] }),
    )
  }
}
```

A [flow](https://docs.bullmq.io/guide/flows) node of a queue the producer's instance registers gets that queue's job
options, as `queue.add` does. A node's `opts` win key by key, and the `queuesOptions` given to `add` win over the
queue's. A producer uses the options of the queues its own instance registers, matched by name, so use the producer of
the instance that serves the queues.

The producer uses the instance's connection, or [its own](#give-a-component-its-own-connection), and never a queue's.

## Configure an instance

`b.config(...)` takes the settings from a node of the application's configuration, or from an object written in code:

```ts
BullMQ((b, { config }) => b.config(config.bullmq).queue(Emails))
```

| Key            | Type                                                             | Default |
| -------------- | ---------------------------------------------------------------- | ------- |
| `connection`   | `{ url, host, port, username, password, db, tls }`, all optional | none    |
| `prefix`       | text                                                             | `bull`  |
| `workers`      | `true` or `false`                                                | `true`  |
| `drainTimeout` | a duration, such as `20s`                                        | `20s`   |

A builder method wins over the block. There is no default server: without a `url` or a `host`, start-up fails.

- **Use your own client** with its container key, `b.connection(kRedis)`. It stays yours to close, and BullMQ needs
  `maxRetriesPerRequest: null` on it.
- **Separate environments** on one Redis server with `prefix`. PostgreSQL ignores it: use one `schema` per environment.
- **Start no worker** in a process that only adds jobs with `b.workers(false)`. A `@QueueEventsHandler` class still listens
  there: import it only in the processes that should hear the events.
- **Use a second server** for one queue with [a connection of its own](#give-a-component-its-own-connection), or for a
  separate set of queues and settings with a named instance, `BullMQ('reports', b => …)`. Each contract belongs to one
  instance.
- **Report to readiness** with `b.health()`. It checks that each worker runs or is paused, and that the workers, and
  the queues, flow producer and queue events producers the instance has opened, reach their store. One nobody has
  injected yet is not checked, nor are queue events: a blocking read holds their connection. The flow producer's check
  reads `<prefix>::meta`, a key outside every queue: when the store's access rules deny it, use
  `b.health({ flowProducer: false })`.

### Give a component its own connection

Everything an instance creates shares its connection. Any of its BullMQ objects can have another one. It takes what
`b.connection(...)` takes: options, a client, or the container key of one.

| Object                | Where to set `connection`                                                                                                             | Without it                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Queue                 | `b.queue(Q, { connection })`                                                                                                          | the instance's                   |
| Worker                | `@QueueProcessor(Q, { worker: { connection } })`, `b.worker(Q, handlers, { connection })` or `b.queue(Q, { worker: { connection } })` | its queue's, then the instance's |
| Queue events          | `@QueueEventsHandler(Q, { queueEvents: { connection } })` or `b.queue(Q, { queueEvents: { connection } })`                            | its queue's, then the instance's |
| Queue events producer | `b.queue(Q, { queueEventsProducer: { connection } })`                                                                                 | its queue's, then the instance's |
| Flow producer         | `b.flowProducer({ connection })`                                                                                                      | the instance's                   |

- What a decorator or `b.worker(...)` sets wins over `b.queue(...)`.
- `b.defaultWorkerOptions({ connection })` is for the workers of the queues that have no connection of their own.
- The instance still needs its connection when every object has another one.
- For a queue on another server, give `b.flowProducer(...)` that connection too. Otherwise its flows go to the instance's
  server, where no worker takes them.
- A client that a worker or queue events use, also through their queue, needs `maxRetriesPerRequest: null`.

#### Fail fast while Redis is down

By default `add()` waits until Redis is back, and so does a request that awaits it. To make it fail at once, turn off the
queue's offline queue and leave the worker's on:

```ts
const redis = { host: 'localhost' }

BullMQ(b =>
  b.connection(redis).queue(Emails, {
    connection: { ...redis, enableOfflineQueue: false },
    worker: { connection: redis },
  }),
)
```

- **Never set `enableOfflineQueue: false` on a worker**: it can freeze the process when the connection drops. A worker takes
  its queue's connection, so name the worker's too, as above. Caffeine logs a warning when a worker has the option.
- A job that a processor adds through this queue fails fast too, and can cost the running job an attempt.
- Until Redis has answered once, `add()` still waits. To fail then too, set `skipWaitingForReady: true` and
  `skipVersionCheck: true` on the queue, next to `connection`:
  - Set both. With the first alone, a queue created while Redis is down keeps failing after Redis is back.
  - An `add()` made before the first connection is up fails, also when Redis is healthy.
  - BullMQ may not store the queue's own settings, such as `streams.events.maxLen`.

### PostgreSQL

```ts
import { createPostgresBackend, withBackend } from 'bullmq'

BullMQ(b =>
  b
    .backend(withBackend(createPostgresBackend))
    .connection({ connectionString: 'postgres://localhost/app', schema: 'bullmq', migrate: true })
    .queue(Emails),
)
```

## Stopping

`app.close()` lets the HTTP servers finish their requests first, then stops taking jobs and waits for the running ones.
After `drainTimeout` it aborts their `signal` and puts them back in the queue, and 2 seconds later it stops waiting. When
the application's `shutdownTimeout` leaves less than `drainTimeout`, the abort comes sooner: `drainTimeout` is an upper
limit, and 2 seconds of the time left are kept to put the jobs back. Event listeners close once the workers have.

- A job put back this way uses none of its `attempts`. It does count toward BullMQ's `maxStartedAttempts`.
- Pass the `signal` to what a long handler awaits. A handler that ignores it keeps its worker's connections open, so the
  process stays up until the handler returns. When the process is killed first, BullMQ recovers the job as stalled,
  once, unless `maxStalledCount` allows more.
- A job can run twice, after a crash for example. Make handlers safe to repeat.

## Traces and metrics

```ts
import { otel } from '@caffeinejs/bullmq/otel'

BullMQ(b => b.connection({ host: 'localhost' }).telemetry(otel()).queue(Emails))
```

Spans and metrics go to the SDK registered with the OpenTelemetry API, or to the `tracerProvider` and `meterProvider` passed
to `otel(...)`. `.telemetry(key)` takes a BullMQ `Telemetry` bound in the container instead.

A trace continues from the code that adds a job into its worker only when a context manager and a propagator are registered
with the OpenTelemetry API, as `NodeSDK` does. The SDK may start after `otel()` is called.

## Test without a server

`fakeBullMQ()` returns BullMQ classes that connect to nothing and keep what they are given. Keep the instance's setup
in a function, so a test can run it and then hand the fake classes to `backend(...)`:

```ts
import type { BullMQConfigurer } from '@caffeinejs/bullmq'

export const emailQueues: BullMQConfigurer = b =>
  b
    .connection({ host: 'localhost' })
    .queue(Emails)
    .worker(Emails, {
      welcome: job => sendWelcome(job.data.userID),
      digest: job => sendDigest(job.data.day),
    })
```

The application installs `BullMQ(emailQueues)`. A test installs the same setup on the fakes, runs the code under test,
then checks what it added and runs a job on its handler:

```ts
import { createApplication } from '@caffeinejs/application'
import { BullMQ } from '@caffeinejs/bullmq'
import { fakeBullMQ } from '@caffeinejs/bullmq/testing'

const bull = fakeBullMQ()
const app = createApplication().install(
  BullMQ((b, kit) => {
    emailQueues(b, kit)
    b.backend(bull.classes)
  }),
)
await app.run()

// Run the code under test here, such as a request to the route that signs a user up.

const emails = bull.queues.find(queue => queue.name === 'emails')!
const worker = bull.workers.find(worker => worker.name === 'emails')!

expect(emails.jobs.map(({ name, data }) => ({ name, data }))).toEqual([{ name: 'welcome', data: { userID: '42' } }])
await worker.deliver(emails.jobs[0]!)

await app.close()
```

- A queue is in `bull.queues` once something injects it. A worker is in `bull.workers` once something injects it or
  the application starts it, which `workers(false)` and `autorun: false` prevent.
- When a `@QueueProcessor` class processes the queue, leave `worker(...)` out of the setup and import the class in the
  test.
- `deliver` runs the job as the worker does, with its schema check, `around`, `@OnJobError` and `notRetryable`, and
  resolves with the job's result. It needs a processor in this process, not a file.
- The fake queue has `add`, `addBulk` and `upsertJobScheduler`, and keeps schedulers in `schedulers`. They resolve with
  a record of the job, not a BullMQ `Job`. A job is kept with the options it was added with, without the queue's
  `defaultJobOptions`.
- The fake flow producer keeps what `add` and `addBulk` are given in `calls`, each node with its queue's
  `defaultJobOptions`, and resolves with nothing. The fake events producer keeps what `publishEvent` is given in
  `published`.
- BullMQ's other methods that read or change the store are missing: calling one throws a `TypeError`.
- Running a job or publishing an event emits nothing: `emit` the event on a fake worker or on one of
  `bull.queueEvents` to reach its listener.
- Retries, backoff, delays, rate limits, a scheduler's runs, flows and stalled jobs happen in the store. Test them
  against a real Redis or PostgreSQL.

## Before production

- Redis needs `maxmemory-policy noeviction`, or it can drop jobs.
- `age` in `removeOnComplete` and `removeOnFail`, and the worker's `drainDelay`, are in seconds. BullMQ's other times are in
  milliseconds.
- BullMQ keeps finished jobs until you set `removeOnComplete` and `removeOnFail`.

BullMQ documents the rest, and all of it works here: [job schedulers](https://docs.bullmq.io/guide/job-schedulers),
[rate limits](https://docs.bullmq.io/guide/rate-limiting), [deduplication](https://docs.bullmq.io/guide/jobs/deduplication),
[cancellation](https://docs.bullmq.io/guide/workers/cancelling-jobs), [telemetry](https://docs.bullmq.io/guide/telemetry) and
[going to production](https://docs.bullmq.io/guide/going-to-production).

## License

[MIT](LICENSE)
