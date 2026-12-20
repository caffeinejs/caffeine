import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { type Application, createApplication } from '@caffeinejs/application'
import {
  $flowProducer,
  $queue,
  $queueEvents,
  $worker,
  BullMQ,
  type BullMQConfigurer,
  flow,
  job,
  JobHandler,
  OnJobError,
  OnQueueEvent,
  queue,
  QueueEventsHandler,
  QueueProcessor,
} from '@caffeinejs/bullmq'
import { otel } from '@caffeinejs/bullmq/otel'
import { Profile, token } from '@caffeinejs/di'
import { createWebApplication, Router } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { propagation, SpanKind } from '@opentelemetry/api'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { type ReadableSpan, type SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import {
  createPostgresBackend,
  DelayedError,
  type Job,
  Queue,
  TelemetryAttributes,
  UnrecoverableError,
  withBackend,
} from 'bullmq'
import { Redis } from 'ioredis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import * as postgres from './internal/postgres/index.js'
import { reachable } from './internal/redis/index.js'
import { required } from './internal/strict.js'

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const redisUp = required('Redis', await reachable(REDIS_URL))
const postgresUp = required('postgres', await postgres.reachable(postgres.POSTGRES_URL))

// Keys are unique per run, so a rerun never meets a job a previous one left behind.
const PREFIX = `caffeine:bullmq:e2e:${randomUUID()}`

const Emails = queue('emails', { welcome: job<{ userID: string }, string>() })
const Media = queue('media', {
  resize: job<{ url: string }, { size: number; pid: number }>(),
})
const Albums = queue('albums', {
  publish: job<{ albumID: string }>(),
  cover: job<{ albumID: string }>(),
})

/** Runs an application until the test ends. `close` ends it sooner. */
async function start(configure: BullMQConfigurer, profiles: string[] = []): Promise<Application<any>> {
  const app = createApplication({ logger: false, profiles }).install(
    BullMQ((b, kit) => {
      b.config({ connection: { url: REDIS_URL } }).prefix(PREFIX)
      configure(b, kit)
    }),
  )
  onTestFinished(() => app.close())
  await app.run()

  return app
}

async function finished(added: Job<any, any, any>, state: 'completed' | 'failed' = 'completed'): Promise<void> {
  await vi.waitFor(async () => expect(await added.getState()).toBe(state), { timeout: 15_000, interval: 50 })
}

/** A queue of BullMQ's own, to look at what an application left behind. */
function plainQueue(name: string): Queue {
  const plain = new Queue(name, { connection: { url: REDIS_URL }, prefix: PREFIX })
  onTestFinished(() => plain.close())

  return plain
}

class ErrThrottled extends Error {}

const Throttled = queue('throttled', { call: job<{ userID: string }, number>() })

@QueueProcessor(Throttled)
@Profile('bullmq-throttled')
class ThrottledProcessor {
  static runs = 0

  @JobHandler(Throttled.jobs.call)
  call(): number {
    ThrottledProcessor.runs++
    if (ThrottledProcessor.runs < 3) {
      throw new ErrThrottled('slow down')
    }
    return ThrottledProcessor.runs
  }

  @OnJobError(ErrThrottled)
  async later(throttled: Job, _error: ErrThrottled, lock?: string): Promise<void> {
    await throttled.moveToDelayed(Date.now() + 50, lock)
    throw new DelayedError()
  }
}

const Heard = queue('heard', { call: job() })

@QueueEventsHandler(Heard)
@Profile('bullmq-heard')
class HeardEvents {
  static readonly completed: string[] = []

  @OnQueueEvent('completed')
  completed({ jobId }: { jobId: string }): void {
    HeardEvents.completed.push(jobId)
  }
}

const Replayed = queue('replayed', { call: job() })

@QueueEventsHandler(Replayed, { queueEvents: { lastEventId: '0-0' } })
@Profile('bullmq-replayed')
class ReplayedEvents {
  static readonly completed: string[] = []

  @OnQueueEvent('completed')
  completed({ jobId }: { jobId: string }): void {
    ReplayedEvents.completed.push(jobId)
  }
}
void [ThrottledProcessor, HeardEvents, ReplayedEvents]

describe.skipIf(!redisUp)('BullMQ over Redis', () => {
  it('runs an added job and stores its result', async () => {
    const app = await start(b => b.queue(Emails).worker(Emails, { welcome: ({ data }) => `sent to ${data.userID}` }))

    const added = await app.container.get($queue(Emails)).add('welcome', { userID: '1' })
    await finished(added)

    const stored = await plainQueue('emails').getJob(added.id!)
    expect(stored!.returnvalue).toBe('sent to 1')
  })

  it('runs a job once when its error is not retryable, and keeps the original as the cause', async () => {
    class ErrBounced extends Error {}
    const Bounced = queue('bounced', { welcome: job() })
    const bounced = new ErrBounced('no such mailbox')
    const failures: Error[] = []
    let runs = 0
    const app = await start(b =>
      b
        .notRetryable(ErrBounced)
        .queue(Bounced, { defaultJobOptions: { attempts: 3 } })
        .worker(Bounced, {
          welcome: () => {
            runs++
            throw bounced
          },
        }),
    )
    app.container.get($worker(Bounced)).on('failed', (_job, error) => failures.push(error))

    const added = await app.container.get($queue(Bounced)).add('welcome', {})
    await finished(added, 'failed')
    await vi.waitFor(() => expect(failures).toHaveLength(1))

    expect(runs).toBe(1)
    expect(failures[0]).toBeInstanceOf(UnrecoverableError)
    expect(failures[0]!.cause).toBe(bounced)
  })

  it('completes a job that an error method delayed, with a single attempt allowed', async () => {
    const app = await start(b => b.queue(Throttled), ['bullmq-throttled'])

    const added = await app.container.get($queue(Throttled)).add('call', { userID: '1' }, { attempts: 1 })
    await finished(added)

    const stored = await plainQueue('throttled').getJob(added.id!)
    expect(stored!.returnvalue).toBe(3)
    expect(stored!.attemptsMade).toBe(1)
  })

  it('puts a job it cannot finish back in its queue, for the next application to complete', async () => {
    const Slow = queue('slow', { work: job<{ id: number }, string>() })
    const started = Promise.withResolvers<void>()
    const first = await start(b =>
      b
        .drainTimeout(200 * Millisecond)
        .queue(Slow)
        .worker(Slow, {
          work: (_job, _token, signal) => {
            started.resolve()
            return new Promise((_resolve, reject) => {
              signal!.addEventListener('abort', () => reject(new Error('aborted')))
            })
          },
        }),
    )
    const added = await first.container.get($queue(Slow)).add('work', { id: 1 })
    await started.promise

    await first.close()

    const left = await plainQueue('slow').getJob(added.id!)
    expect(await left!.getState()).toBe('waiting')
    expect(left!.attemptsMade).toBe(0)

    await start(b => b.queue(Slow).worker(Slow, { work: () => 'done' }))
    await finished(left!)
    expect((await plainQueue('slow').getJob(added.id!))!.returnvalue).toBe('done')
  })

  it('answers a request that waits for a job while the application closes', async () => {
    const Reports = queue('reports', { build: job<{ id: number }, string>() })
    const handling = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const router = new Router('/')
    router.get('/report').handler(async () => {
      handling.resolve()
      await release.promise
      const added = await app.container.get($queue(Reports)).add('build', { id: 1 })
      return { report: await added.waitUntilFinished(events, 10 * Second) }
    })
    router.get('/other').handler(() => ({ ok: true }))
    const app = createWebApplication({ adapter: node(), logger: false })
      .install(
        BullMQ(b =>
          b
            .connection({ url: REDIS_URL })
            .prefix(PREFIX)
            .queue(Reports)
            .worker(Reports, { build: ({ data }) => `report ${data.id}` }),
        ),
      )
      .mount(router)
    onTestFinished(() => app.close())
    await app.run({ host: '127.0.0.1', port: 0 })
    const events = app.container.get($queueEvents(Reports))

    const answer = app.request('/report')
    await handling.promise
    const closing = app.close()
    try {
      // The job is added only once the application is closing, for a worker that must still be there.
      await vi.waitFor(async () => expect((await app.request('/other')).status).toBe(503))
    } finally {
      release.resolve()
    }

    const response = await answer
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ report: 'report 1' })
    await closing
  })

  it('waits for a job through the injected queue events, where no worker starts', async () => {
    const Builds = queue('builds', { build: job<{ id: number }, string>() })
    const api = createApplication({ logger: false }).install(
      BullMQ(b =>
        b
          .config({ connection: { url: REDIS_URL } })
          .prefix(PREFIX)
          .workers(false)
          .queue(Builds),
      ),
    )
    onTestFinished(() => api.close())
    await api.bootstrap()
    const release = Promise.withResolvers<true>()
    await start(b =>
      b.queue(Builds).worker(Builds, {
        // Reports progress until released, so the events object hears the job whenever its first read comes.
        build: async job => {
          for (let tick = 1; ; tick++) {
            await job.updateProgress(tick)
            if (await Promise.race([release.promise, delay(50, false)])) {
              return `build ${job.data.id}`
            }
          }
        },
      }),
    )
    const events = api.container.get($queueEvents(Builds))

    const added = await api.container.get($queue(Builds)).add('build', { id: 1 })
    await new Promise<void>(resolve => events.on('progress', ({ jobId }) => jobId === added.id && resolve()))
    const completed = new Promise(resolve =>
      events.on('completed', heard => heard.jobId === added.id && resolve(heard)),
    )
    const result = added.waitUntilFinished(events, 10 * Second)
    release.resolve(true)

    expect(await result).toBe('build 1')
    expect(await completed).toMatchObject({ jobId: added.id, returnvalue: 'build 1' })
  })

  it("schedules every run of a job scheduler with the queue's own repeat strategy", async () => {
    const Ticks = queue('ticks', { tick: job() })
    const runs: number[] = []
    const app = await start(b =>
      b
        // No cron: without the strategy, the second run could not be scheduled.
        .queue(Ticks, { settings: { repeatStrategy: millis => millis + 100 } })
        .worker(Ticks, { tick: () => void runs.push(Date.now()) }),
    )
    const ticks = app.container.get($queue(Ticks))

    await ticks.upsertJobScheduler('every-tick', { pattern: 'tick' }, { name: 'tick', data: {} })
    await vi.waitFor(() => expect(runs.length).toBeGreaterThanOrEqual(2), { timeout: 10_000 })

    await ticks.removeJobScheduler('every-tick')
  })

  it('keeps the jobs of two prefixes apart', async () => {
    const seen: Record<string, string[]> = { staging: [], production: [] }
    const run = (environment: string) =>
      start(b =>
        b
          .prefix(`${PREFIX}:${environment}`)
          .queue(Emails)
          .worker(Emails, {
            welcome: ({ data }) => {
              seen[environment]!.push(data.userID)
              return environment
            },
          }),
      )
    const staging = await run('staging')
    const production = await run('production')

    const jobs = await Promise.all([
      staging.container.get($queue(Emails)).add('welcome', { userID: 'tester' }),
      production.container.get($queue(Emails)).add('welcome', { userID: 'customer' }),
    ])
    await Promise.all(jobs.map(added => finished(added)))

    expect(seen).toEqual({ staging: ['tester'], production: ['customer'] })
  })

  it("runs a flow's parent after its children", async () => {
    const order: string[] = []
    const app = await start(b =>
      b.queue(Albums).worker(Albums, {
        publish: ({ name }) => void order.push(name),
        cover: ({ name, data }) => void order.push(`${name} ${data.albumID}`),
      }),
    )

    const node = await app.container
      .get($flowProducer())
      .add(
        flow(
          Albums.jobs.publish,
          { albumID: '1' },
          { children: [flow(Albums.jobs.cover, { albumID: '1a' }), flow(Albums.jobs.cover, { albumID: '1b' })] },
        ),
      )
    await finished(node.job)

    expect(order).toHaveLength(3)
    expect(order.slice(0, 2).toSorted()).toEqual(['cover 1a', 'cover 1b'])
    expect(order[2]).toBe('publish')
  })

  it('stores a flow job with the options of its queue, from add and from addBulk', async () => {
    const app = await start(b =>
      b
        .defaultJobOptions({ removeOnFail: 7 })
        .queue(Albums, { defaultJobOptions: { attempts: 3 } })
        .workers(false),
    )
    const producer = app.container.get($flowProducer())

    const added = await producer.add(
      flow(Albums.jobs.publish, { albumID: '1' }, { children: [flow(Albums.jobs.cover, { albumID: '1a' })] }),
    )
    const [bulk] = await producer.addBulk([flow(Albums.jobs.publish, { albumID: '2' })])

    const albums = plainQueue('albums')
    const ids = [added.job.id!, added.children![0]!.job.id!, bulk!.job.id!]
    for (const id of ids) {
      const stored = await albums.getJob(id)
      expect(stored!.opts).toMatchObject({ attempts: 3, removeOnFail: 7 })
    }
  })

  it('runs a sandboxed file in a process of its own', async () => {
    const file = fileURLToPath(new URL('./_testdata/bullmq_media.cjs', import.meta.url))
    const app = await start(b => b.queue(Media).worker(Media, file))

    const added = await app.container.get($queue(Media)).add('resize', { url: 'abc' })
    await finished(added)

    const { returnvalue } = (await plainQueue('media').getJob(added.id!))!
    expect(returnvalue).toEqual({ size: 3, pid: expect.any(Number) })
    expect(returnvalue.pid).not.toBe(process.pid)
  })

  it('tells a queue event handler which job completed', async () => {
    const app = await start(
      b =>
        b
          // From the start of the stream: the job could otherwise complete before the listener has connected.
          .queue(Heard, { queueEvents: { lastEventId: '0-0' } })
          .worker(Heard, { call: () => undefined }),
      ['bullmq-heard'],
    )

    const added = await app.container.get($queue(Heard)).add('call', {})

    await vi.waitFor(() => expect(HeardEvents.completed).toEqual([added.id]), { timeout: 15_000 })
  })

  it('replays the stream for a handler class that sets lastEventId', async () => {
    const worker = await start(b => b.queue(Replayed).worker(Replayed, { call: () => undefined }))
    const added = await worker.container.get($queue(Replayed)).add('call', {})
    await finished(added)
    await worker.close()

    await start(b => b.queue(Replayed), ['bullmq-replayed'])

    await vi.waitFor(() => expect(ReplayedEvents.completed).toEqual([added.id]), { timeout: 15_000 })
  })

  it('uses a client bound in the container and leaves it open', async () => {
    const client = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
    onTestFinished(() => void client.disconnect())
    const kRedis = token<Redis>(Symbol('redis'))
    const app = await start((b, { container }) => {
      container.bind(kRedis, t => t.toValue(client))
      b.connection(kRedis)
        .queue(Emails)
        .worker(Emails, { welcome: ({ data }) => data.userID })
    })

    await finished(await app.container.get($queue(Emails)).add('welcome', { userID: '1' }))
    await app.close()

    await expect(client.ping()).resolves.toBe('PONG')
  })

  it('carries the trace from the code that adds a job to the worker that runs it', async () => {
    const jobID = randomUUID()
    const ended: ReadableSpan[] = []
    const consumed = Promise.withResolvers<void>()
    const latch: SpanProcessor = {
      onStart: () => undefined,
      onEnd: span => {
        ended.push(span)
        if (span.kind === SpanKind.CONSUMER && span.attributes[TelemetryAttributes.JobId] === jobID) {
          consumed.resolve()
        }
      },
      forceFlush: async () => undefined,
      shutdown: async () => undefined,
    }
    const tracerProvider = new TracerProvider({ spanProcessors: [latch] })
    propagation.setGlobalPropagator(new W3CTraceContextPropagator())
    onTestFinished(async () => {
      await tracerProvider.shutdown()
      propagation.disable()
    })
    const app = await start(b =>
      b
        .telemetry(otel({ tracerProvider }))
        .queue(Emails)
        .worker(Emails, { welcome: async () => 'sent' }),
    )

    await app.container.get($queue(Emails)).add('welcome', { userID: '1' }, { jobId: jobID })
    await consumed.promise

    const ofJob = (kind: SpanKind) =>
      ended.find(span => span.kind === kind && span.attributes[TelemetryAttributes.JobId] === jobID)!
    const producer = ofJob(SpanKind.PRODUCER)
    const consumer = ofJob(SpanKind.CONSUMER)
    expect(consumer.spanContext().traceId).toBe(producer.spanContext().traceId)
    expect(consumer.parentSpanContext?.spanId).toBe(producer.spanContext().spanId)
  })
})

describe.skipIf(!postgresUp)('BullMQ over PostgreSQL', () => {
  it('runs an added job and stores its result, in a schema of its own', async () => {
    const schema = `bullmq_${randomUUID().replaceAll('-', '')}`
    const pool = postgres.newPool(1)
    onTestFinished(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.end()
    })
    const app = await start(b =>
      b
        .backend(withBackend(createPostgresBackend))
        .connection({ connectionString: postgres.POSTGRES_URL, schema, migrate: true })
        .queue(Emails)
        .worker(Emails, { welcome: ({ data }) => `sent to ${data.userID}` }),
    )
    const emails = app.container.get($queue(Emails))

    const added = await emails.add('welcome', { userID: '1' })
    await finished(added)

    expect((await emails.getJob(added.id!))!.returnvalue).toBe('sent to 1')
    await app.close()
  })
})
