import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { type Application, createApplication } from '@caffeinejs/application'
import {
  IFlowProducer,
  IJob,
  IQueue,
  IQueueEvents,
  IQueueEventsProducer,
  IWorker,
  BullMQ,
  type BullMQConfigurer,
  event,
  flow,
  job,
  JobHandler,
  JobScoped,
  OnJobError,
  OnQueueEvent,
  queue,
  QueueEventsHandler,
  QueueProcessor,
} from '@caffeinejs/bullmq'
import { otel } from '@caffeinejs/bullmq/otel'
import {
  $i,
  ErrOutOfScope,
  Injectable,
  Lifetime,
  type OnDestroy,
  Profile,
  type Provider,
  Scopes,
  token,
} from '@caffeinejs/di'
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
import type { Pool, PoolClient } from 'pg'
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

/** Waits until a queue holds exactly these counts: every test has a queue of its own, so they are exact. */
async function settled(counted: Queue, counts: { completed: number; failed: number }): Promise<void> {
  await vi.waitFor(async () => expect(await counted.getJobCounts('completed', 'failed')).toEqual(counts), {
    timeout: 25_000,
    interval: 100,
  })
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

const Announced = queue('announced', {}, { events: { noted: event<{ note: string }>() } })

@QueueEventsHandler(Announced, { queueEvents: { lastEventId: '0-0' } })
@Profile('bullmq-announced')
class AnnouncedEvents {
  static readonly noted: { note: string }[] = []

  @OnQueueEvent(Announced.events.noted)
  noted(fields: { note: string }): void {
    AnnouncedEvents.noted.push(fields)
  }
}

const Posted = queue('posted', {}, { events: { noted: event<{ note: string }>() } })

// Postgres reads events with `id > cursor`, so '0' replays the stream from its start, as '0-0' does on Redis.
@QueueEventsHandler(Posted, { queueEvents: { lastEventId: '0' } })
@Profile('bullmq-posted')
class PostedEvents {
  static readonly noted: { note: string }[] = []

  @OnQueueEvent(Posted.events.noted)
  noted(fields: { note: string }): void {
    PostedEvents.noted.push(fields)
  }
}

interface ChargeResult {
  job: string | undefined
  tenant: string
  ledger: boolean
  audited: boolean
  live: boolean
}

const Tenants = queue('tenants', { charge: job<{ tenant: string }, ChargeResult>() })

@Injectable([IJob()])
@JobScoped()
@Profile('bullmq-scope-tenants')
class Tenant implements OnDestroy {
  static created = 0
  static destroyed = 0

  destroyed = false

  constructor(private readonly job: Job<{ tenant: string }>) {
    Tenant.created++
  }

  // Read when asked, not in the constructor, which runs before the job's data is checked.
  get name(): string {
    return this.job.data.tenant
  }

  onDestroy(): void {
    Tenant.destroyed++
    this.destroyed = true
  }
}

@Injectable([Tenant])
@JobScoped()
@Profile('bullmq-scope-tenants')
class TenantLedger {
  constructor(readonly tenant: Tenant) {}
}

@Injectable([$i.provide(Tenant)])
@Profile('bullmq-scope-tenants')
class TenantAudit {
  constructor(private readonly tenant: Provider<Tenant>) {}

  current(): Tenant {
    return this.tenant.get()
  }
}

@QueueProcessor(Tenants, [Tenant, TenantLedger, TenantAudit, IJob()], { worker: { concurrency: 16 } })
@JobScoped()
@Profile('bullmq-scope-tenants')
class TenantProcessor {
  static entered = 0
  static wave = Promise.withResolvers<void>()

  constructor(
    private readonly tenant: Tenant,
    private readonly ledger: TenantLedger,
    private readonly audit: TenantAudit,
    private readonly job: Job,
  ) {}

  @JobHandler(Tenants.jobs.charge)
  async charge(job: Job): Promise<ChargeResult> {
    TenantProcessor.entered++
    if (TenantProcessor.entered === 16) {
      TenantProcessor.wave.resolve()
    }
    // The first sixteen jobs are all inside before any goes on: with no overlap the test times out.
    await TenantProcessor.wave.promise

    await job.updateProgress(1)
    const audited = this.audit.current()
    await job.updateProgress(2)

    return {
      job: this.job.id,
      tenant: this.tenant.name,
      ledger: this.ledger.tenant === this.tenant,
      audited: audited === this.tenant,
      live: !this.tenant.destroyed,
    }
  }
}

const Attempts = queue('attempts', { call: job<unknown, number>() })

@Injectable()
@JobScoped()
@Profile('bullmq-scope-attempts')
class Attempt implements OnDestroy {
  static created = 0
  static readonly ended: number[] = []

  readonly id = ++Attempt.created

  onDestroy(): void {
    Attempt.ended.push(this.id)
  }
}

@QueueProcessor(Attempts, [Attempt])
@JobScoped()
@Profile('bullmq-scope-attempts')
class AttemptProcessor {
  constructor(private readonly attempt: Attempt) {}

  @JobHandler(Attempts.jobs.call)
  call(job: Job): number {
    if (job.attemptsMade < 2) {
      throw new Error('try again')
    }

    return this.attempt.id
  }
}

const Holds = queue('holds', { hold: job<unknown, string>() })

@Injectable()
@JobScoped()
@Profile('bullmq-scope-holds')
class Hold implements OnDestroy {
  static created = 0
  static readonly ended: number[] = []

  readonly id = ++Hold.created

  onDestroy(): void {
    Hold.ended.push(this.id)
  }
}

@QueueProcessor(Holds, [Hold])
@JobScoped()
@Profile('bullmq-scope-holds')
class HoldProcessor {
  static started = Promise.withResolvers<void>()
  static finish = false

  constructor(readonly hold: Hold) {}

  @JobHandler(Holds.jobs.hold)
  wait(_job: Job, _token?: string, signal?: AbortSignal): string | Promise<string> {
    if (HoldProcessor.finish) {
      return 'done'
    }

    HoldProcessor.started.resolve()

    return new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new Error('aborted')))
    })
  }
}

const Isolated = queue('isolated', { probe: job<unknown, { requestInJob: boolean; job: string | undefined }>() })

@Injectable()
@Lifetime(Scopes.REQUEST)
@Profile('bullmq-scope-http')
class Caller {}

const Transfers = queue('transfers', { move: job<{ fail: boolean }, string>() })
const TABLE = postgres.tableName()
const kPool = token<Pool>(Symbol('pool'))

class ErrDeclined extends Error {}

@Injectable([kPool, IJob()])
@JobScoped()
@Profile('bullmq-scope-transfers')
class UnitOfWork implements OnDestroy {
  static readonly ended: Record<string, 'commit' | 'rollback'> = {}
  static released = 0

  #client: PoolClient | undefined
  #committed = false

  constructor(
    private readonly pool: Pool,
    private readonly job: Job,
  ) {}

  async query(text: string, values: unknown[]): Promise<void> {
    if (this.#client === undefined) {
      this.#client = await this.pool.connect()
      await this.#client.query('BEGIN')
    }

    await this.#client.query(text, values)
  }

  async commit(): Promise<void> {
    await this.#client!.query('COMMIT')
    this.#committed = true
    UnitOfWork.ended[this.job.id!] = 'commit'
  }

  async onDestroy(): Promise<void> {
    const client = this.#client
    if (client === undefined) {
      return
    }

    try {
      if (!this.#committed) {
        await client.query('ROLLBACK')
        UnitOfWork.ended[this.job.id!] = 'rollback'
      }
    } finally {
      client.release()
      UnitOfWork.released++
    }
  }
}

@Injectable([UnitOfWork, IJob()])
@JobScoped()
@Profile('bullmq-scope-transfers')
class TransferLegs {
  constructor(
    private readonly work: UnitOfWork,
    private readonly job: Job,
  ) {}

  add(leg: string): Promise<void> {
    return this.work.query(`INSERT INTO ${TABLE} (job, leg) VALUES ($1, $2)`, [this.job.id, leg])
  }
}

@QueueProcessor(Transfers, [UnitOfWork, TransferLegs], { worker: { concurrency: 8 } })
@JobScoped()
@Profile('bullmq-scope-transfers')
class TransferProcessor {
  constructor(
    private readonly work: UnitOfWork,
    private readonly legs: TransferLegs,
  ) {}

  @JobHandler(Transfers.jobs.move)
  async move(job: Job<{ fail: boolean }>): Promise<string> {
    await this.legs.add('debit')
    if (job.data.fail) {
      throw new ErrDeclined()
    }

    await this.legs.add('credit')
    await this.work.commit()

    return 'moved'
  }
}

const Urgent = queue('urgent', { run: job<{ n: number }, number>() })
const kUrgentWorkerClient = token<Redis>(Symbol('urgent-worker-client'))

@QueueProcessor(Urgent, { worker: { connection: kUrgentWorkerClient } })
@Profile('bullmq-own-connections')
class UrgentProcessor {
  @JobHandler(Urgent.jobs.run)
  run(): number {
    return 1
  }
}

void [
  UrgentProcessor,
  ThrottledProcessor,
  HeardEvents,
  ReplayedEvents,
  AnnouncedEvents,
  PostedEvents,
  Tenant,
  TenantLedger,
  TenantAudit,
  TenantProcessor,
  Attempt,
  AttemptProcessor,
  Hold,
  HoldProcessor,
  Caller,
  UnitOfWork,
  TransferLegs,
  TransferProcessor,
]

describe.skipIf(!redisUp)('BullMQ over Redis', () => {
  it('runs an added job and stores its result', async () => {
    const app = await start(b => b.queue(Emails).worker(Emails, { welcome: ({ data }) => `sent to ${data.userID}` }))

    const added = await app.container.get(IQueue(Emails)).add('welcome', { userID: '1' })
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
    app.container.get(IWorker(Bounced)).on('failed', (_job, error) => failures.push(error))

    const added = await app.container.get(IQueue(Bounced)).add('welcome', {})
    await finished(added, 'failed')
    await vi.waitFor(() => expect(failures).toHaveLength(1))

    expect(runs).toBe(1)
    expect(failures[0]).toBeInstanceOf(UnrecoverableError)
    expect(failures[0]!.cause).toBe(bounced)
  })

  it('completes a job that an error method delayed, with a single attempt allowed', async () => {
    const app = await start(b => b.queue(Throttled), ['bullmq-throttled'])

    const added = await app.container.get(IQueue(Throttled)).add('call', { userID: '1' }, { attempts: 1 })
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
    const added = await first.container.get(IQueue(Slow)).add('work', { id: 1 })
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
      const added = await app.container.get(IQueue(Reports)).add('build', { id: 1 })
      return { report: await added.waitUntilFinished(events, 10 * Second) }
    })
    router.get('/other').handler(() => ({ ok: true }))
    const app = createWebApplication({ adapter: node(), logger: false })
      .install(
        BullMQ(b =>
          b
            .connection({ url: REDIS_URL })
            .prefix(PREFIX)
            // From the stream's start, so the job's end is heard however late the events object's first read comes.
            .queue(Reports, { queueEvents: { lastEventId: '0' } })
            .worker(Reports, { build: ({ data }) => `report ${data.id}` }),
        ),
      )
      .mount(router)
    onTestFinished(() => app.close())
    await app.run({ host: '127.0.0.1', port: 0 })
    const events = app.container.get(IQueueEvents(Reports))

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
    const events = api.container.get(IQueueEvents(Builds))

    const added = await api.container.get(IQueue(Builds)).add('build', { id: 1 })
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
    const ticks = app.container.get(IQueue(Ticks))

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
      staging.container.get(IQueue(Emails)).add('welcome', { userID: 'tester' }),
      production.container.get(IQueue(Emails)).add('welcome', { userID: 'customer' }),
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
      .get(IFlowProducer())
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
    const producer = app.container.get(IFlowProducer())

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

    const added = await app.container.get(IQueue(Media)).add('resize', { url: 'abc' })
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

    const added = await app.container.get(IQueue(Heard)).add('call', {})

    await vi.waitFor(() => expect(HeardEvents.completed).toEqual([added.id]), { timeout: 15_000 })
  })

  it('replays the stream for a handler class that sets lastEventId', async () => {
    const worker = await start(b => b.queue(Replayed).worker(Replayed, { call: () => undefined }))
    const added = await worker.container.get(IQueue(Replayed)).add('call', {})
    await finished(added)
    await worker.close()

    await start(b => b.queue(Replayed), ['bullmq-replayed'])

    await vi.waitFor(() => expect(ReplayedEvents.completed).toEqual([added.id]), { timeout: 15_000 })
  })

  it('delivers a custom event from the producer to a queue event handler', async () => {
    const app = await start(b => b.queue(Announced), ['bullmq-announced'])

    await app.container.get(IQueueEventsProducer(Announced)).publishEvent({ eventName: 'noted', note: 'hello' })

    await vi.waitFor(() => expect(AnnouncedEvents.noted).toEqual([{ note: 'hello' }]), { timeout: 15_000 })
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

    await finished(await app.container.get(IQueue(Emails)).add('welcome', { userID: '1' }))
    await app.close()

    await expect(client.ping()).resolves.toBe('PONG')
  })

  it('lets a queue and the flow producer fail fast while their worker keeps its own client', async () => {
    const client = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
    onTestFinished(() => void client.disconnect())
    const failFast = { url: REDIS_URL, enableOfflineQueue: false }
    const app = await start(
      (b, { container }) => {
        container.bind(kUrgentWorkerClient, t => t.toValue(client))
        b.queue(Urgent, { connection: failFast }).flowProducer({ connection: failFast })
      },
      ['bullmq-own-connections'],
    )
    const urgent = app.container.get(IQueue(Urgent))
    const producer = app.container.get(IFlowProducer())
    await Promise.all([urgent.waitUntilReady(), producer.waitUntilReady()])

    const direct = await urgent.add('run', { n: 1 })
    const node = await producer.add(flow(Urgent.jobs.run, { n: 2 }, { children: [flow(Urgent.jobs.run, { n: 3 })] }))
    await finished(direct)
    await finished(node.job)

    expect(urgent.opts.connection).toMatchObject({ enableOfflineQueue: false })
    expect(producer.opts.connection).toMatchObject({ enableOfflineQueue: false })
    expect(app.container.get(IWorker(Urgent)).opts.connection).toBe(client)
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

    await app.container.get(IQueue(Emails)).add('welcome', { userID: '1' }, { jobId: jobID })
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
    const emails = app.container.get(IQueue(Emails))

    const added = await emails.add('welcome', { userID: '1' })
    await finished(added)

    expect((await emails.getJob(added.id!))!.returnvalue).toBe('sent to 1')
    await app.close()
  })

  it('delivers a custom event over PostgreSQL', async () => {
    const schema = `bullmq_${randomUUID().replaceAll('-', '')}`
    const pool = postgres.newPool(1)
    onTestFinished(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.end()
    })
    const app = await start(
      b =>
        b
          .backend(withBackend(createPostgresBackend))
          .connection({ connectionString: postgres.POSTGRES_URL, schema, migrate: true })
          .queue(Posted),
      ['bullmq-posted'],
    )

    await app.container.get(IQueueEventsProducer(Posted)).publishEvent({ eventName: 'noted', note: 'hello' })

    await vi.waitFor(() => expect(PostedEvents.noted).toEqual([{ note: 'hello' }]), { timeout: 15_000 })
    await app.close()
  })
})

describe.skipIf(!redisUp)('a job scope over Redis', () => {
  it('gives each of many jobs running at once its own instances, shared by what the job resolves', async () => {
    const app = await start(b => b.queue(Tenants), ['bullmq-scope-tenants'])

    const added = await app.container
      .get(IQueue(Tenants))
      .addBulk(Array.from({ length: 200 }, (_, i) => ({ name: 'charge' as const, data: { tenant: `t-${i}` } })))
    await settled(plainQueue('tenants'), { completed: 200, failed: 0 })

    const plain = plainQueue('tenants')
    const stored = await Promise.all(added.map(each => plain.getJob(each.id!)))
    for (const [i, each] of stored.entries()) {
      expect(each!.returnvalue).toEqual({
        job: added[i]!.id,
        tenant: `t-${i}`,
        ledger: true,
        audited: true,
        live: true,
      })
    }
    expect(Tenant.created).toBe(200)
    expect(Tenant.destroyed).toBe(200)
  })

  it('gives each attempt of a retried job a scope of its own', async () => {
    const app = await start(b => b.queue(Attempts), ['bullmq-scope-attempts'])

    const added = await app.container.get(IQueue(Attempts)).add('call', {}, { attempts: 3 })
    await finished(added)

    expect((await plainQueue('attempts').getJob(added.id!))!.returnvalue).toBe(3)
    expect(Attempt.ended).toEqual([1, 2, 3])
  })

  it('destroys what a running job built when the application closes under it, and the next application completes the job', async () => {
    const first = await start(b => b.drainTimeout(200 * Millisecond).queue(Holds), ['bullmq-scope-holds'])
    const added = await first.container.get(IQueue(Holds)).add('hold', {})
    await HoldProcessor.started.promise

    await first.close()

    const left = await plainQueue('holds').getJob(added.id!)
    expect(Hold.ended).toEqual([1])
    expect(await left!.getState()).toBe('waiting')

    HoldProcessor.finish = true
    await start(b => b.queue(Holds), ['bullmq-scope-holds'])
    await finished(left!)

    expect((await plainQueue('holds').getJob(added.id!))!.returnvalue).toBe('done')
    expect(Hold.ended).toEqual([1, 2])
  })

  it('keeps a request and the job it waits for apart', async () => {
    const outOfScope = (read: () => unknown) => {
      try {
        read()
        return false
      } catch (err) {
        return err instanceof ErrOutOfScope
      }
    }
    const router = new Router('/')
    router.get('/probe').handler(async () => {
      const added = await app.container.get(IQueue(Isolated)).add('probe', {})

      return {
        caller: app.container.get(Caller) instanceof Caller,
        jobInRequest: outOfScope(() => app.container.get(IJob())),
        added: added.id,
        ...(await added.waitUntilFinished(events, 10 * Second)),
      }
    })
    const app = createWebApplication({ adapter: node(), logger: false, profiles: ['bullmq-scope-http'] })
      .install(
        BullMQ(b =>
          b
            .connection({ url: REDIS_URL })
            .prefix(PREFIX)
            // From the stream's start, so the job's end is heard however late the events object's first read comes.
            .queue(Isolated, { queueEvents: { lastEventId: '0' } })
            .worker(Isolated, {
              probe: () => ({
                requestInJob: outOfScope(() => app.container.get(Caller)),
                job: app.container.get(IJob()).id,
              }),
            }),
        ),
      )
      .mount(router)
    onTestFinished(() => app.close())
    await app.run({ host: '127.0.0.1', port: 0 })
    const events = app.container.get(IQueueEvents(Isolated))

    const response = await app.request('/probe')

    expect(response.status).toBe(200)
    const body = (await response.json()) as { job: unknown }
    expect(typeof body.job).toBe('string')
    expect(body).toEqual({ caller: true, jobInRequest: true, added: body.job, requestInJob: true, job: body.job })
  })
})

describe.skipIf(!redisUp || !postgresUp)('a job scope over Redis and PostgreSQL', () => {
  it('rolls back the transaction of every failed job, commits the others, and returns every connection', async () => {
    const admin = postgres.newPool(1)
    // The application has fewer connections than the worker's concurrency.
    const pool = postgres.newPool(4)
    onTestFinished(async () => {
      await admin.query(`DROP TABLE IF EXISTS ${TABLE}`)
      await admin.end()
      await pool.end()
    })
    await admin.query(`CREATE TABLE ${TABLE} (job text NOT NULL, leg text NOT NULL)`)
    const app = await start(
      (b, { container }) => {
        container.bind(kPool, t => t.toValue(pool))
        b.queue(Transfers)
      },
      ['bullmq-scope-transfers'],
    )
    const failures: Error[] = []
    app.container.get(IWorker(Transfers)).on('failed', (_job, error) => failures.push(error))

    const added = await app.container
      .get(IQueue(Transfers))
      .addBulk(Array.from({ length: 60 }, (_, i) => ({ name: 'move' as const, data: { fail: i % 3 === 0 } })))
    await settled(plainQueue('transfers'), { completed: 40, failed: 20 })
    await vi.waitFor(() => expect(failures).toHaveLength(20))

    const rows = await admin.query<{ job: string; leg: string }>(`SELECT job, leg FROM ${TABLE}`)
    const kept = added.filter((_, i) => i % 3 !== 0)
    expect(rows.rows.map(({ job, leg }) => `${job} ${leg}`).toSorted()).toEqual(
      kept.flatMap(({ id }) => [`${id} credit`, `${id} debit`]).toSorted(),
    )
    expect(UnitOfWork.ended).toEqual(
      Object.fromEntries(added.map((each, i) => [each.id!, i % 3 === 0 ? 'rollback' : 'commit'])),
    )
    expect(UnitOfWork.released).toBe(60)
    expect(pool.waitingCount).toBe(0)
    expect(pool.idleCount).toBe(pool.totalCount)
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(ErrDeclined)
    }
  })
})
