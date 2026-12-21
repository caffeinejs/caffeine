import { createApplication } from '@caffeinejs/application'
import {
  $i,
  ErrOutOfScope,
  Injectable,
  Keys,
  Lifetime,
  type OnBootstrap,
  type OnDestroy,
  Profile,
  type Provider,
  Scopes,
} from '@caffeinejs/di'
import type { Job } from 'bullmq'
import { describe, expect, it, vi } from 'vitest'

import { deferred, fakeBullMQ } from '../bullmq.testkit.js'
import { event, job, queue, type TypedQueue } from '../contract.js'
import {
  JobHandler,
  OnJobError,
  OnQueueEvent,
  OnWorkerEvent,
  QueueEventsHandler,
  QueueProcessor,
} from '../decorators/index.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { BullMQ, type BullMQConfigurer } from '../feature.js'
import { $job, JobScope } from '../job_scope.js'
import { $queue, $worker } from '../tokens.js'

// An application holds every class the file decorates: each test names its own by profile.

function application(profile: string, configure: BullMQConfigurer) {
  const bull = fakeBullMQ()
  const app = createApplication({ profiles: [profile] }).install(
    BullMQ((b, kit) => {
      b.backend(bull.classes).connection({ host: 'redis' })
      configure(b, kit)
    }),
  )

  return { app, ...bull }
}

const Plain = queue('plain', { work: job() }, { events: { noted: event<{ note: string }>() } })

@QueueProcessor(Plain)
@Profile('plain')
class PlainProcessor {
  @JobHandler(Plain.jobs.work)
  work(): void {}
}

@QueueEventsHandler(Plain)
@Profile('plain')
class PlainEvents {
  static readonly completed: string[] = []

  @OnQueueEvent('completed')
  completed({ jobId }: { jobId: string }): void {
    PlainEvents.completed.push(jobId)
  }
}

@Injectable()
@Profile('audit')
class AuditLog {
  readonly completed: string[] = []
}

@QueueEventsHandler(Plain)
@Profile('noted')
class NotedEvents {
  static readonly heard: unknown[][] = []

  @OnQueueEvent(Plain.events.noted)
  noted(fields: { note: string }, id: string): void {
    NotedEvents.heard.push([fields, id])
  }
}

@QueueEventsHandler(Plain, [AuditLog])
@Profile('audit')
class Audit {
  constructor(private readonly log: AuditLog) {}

  @OnQueueEvent('completed')
  completed({ jobId }: { jobId: string }): void {
    this.log.completed.push(jobId)
  }
}

// The readiness test: a component whose bootstrap hook waits for another component's.

const Ready = queue('ready', { work: job() })

@Injectable()
@Profile('ready')
class Database implements OnBootstrap {
  connected = false

  onBootstrap(): void {
    this.connected = true
  }
}

@Injectable([Database])
@Profile('ready')
class Cache implements OnBootstrap {
  static workersAtBootstrap: () => number
  static seen: { connected: boolean; workers: number } | undefined

  constructor(private readonly database: Database) {}

  onBootstrap(): void {
    Cache.seen = { connected: this.database.connected, workers: Cache.workersAtBootstrap() }
  }
}

@QueueProcessor(Ready, [Cache])
@Profile('ready')
class ReadyProcessor {
  constructor(readonly cache: Cache) {}

  @JobHandler(Ready.jobs.work)
  work(): void {}
}

@QueueProcessor(Plain)
@Lifetime(Scopes.REQUEST)
@Profile('request')
class RequestProcessor {
  @JobHandler(Plain.jobs.work)
  work(): void {}
}

// The whole path of a job through one processor.

class ErrRefund extends Error {}

const Orders = queue('orders', { place: job<{ id: string }, string>(), refund: job() })

@QueueProcessor(Orders)
@Profile('orders')
class OrderProcessor {
  readonly trace: string[] = []

  @JobHandler(Orders.jobs.place)
  async place(job: Job<{ id: string }, string, 'place'>): Promise<string> {
    this.trace.push(`place ${job.id}`)
    return `placed ${job.data.id}`
  }

  @JobHandler(Orders.jobs.refund)
  refund(job: Job): Promise<void> {
    this.trace.push(`refund ${job.id}`)
    return Promise.reject(new ErrRefund())
  }

  @OnJobError(ErrRefund)
  onRefund(job: Job): void {
    this.trace.push(`error ${job.id}`)
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job): void {
    this.trace.push(`completed ${job.id}`)
  }
}

@QueueProcessor(Plain)
@Lifetime(Scopes.TRANSIENT)
@Profile('transient')
class TransientProcessor implements OnDestroy {
  static readonly trace: string[] = []
  static #count = 0

  readonly #id = ++TransientProcessor.#count

  @JobHandler(Plain.jobs.work)
  async work(): Promise<void> {
    TransientProcessor.trace.push(`work ${this.#id}`)
  }

  onDestroy(): void {
    TransientProcessor.trace.push(`destroy ${this.#id}`)
  }
}

// The close-order test: a job held past the start of the close, using at its end what it injects.

const Late = queue('late', { work: job() })

@Injectable()
@Profile('late')
class LateClient implements OnDestroy {
  open = true

  onDestroy(): void {
    this.open = false
  }
}

@QueueProcessor(Late, [LateClient, $queue(Late)])
@Profile('late')
class LateProcessor {
  static readonly started = deferred()
  static readonly release = deferred()
  static atTheEnd: { client: boolean; queue: boolean } | undefined

  constructor(
    private readonly client: LateClient,
    private readonly late: TypedQueue<typeof Late>,
  ) {}

  @JobHandler(Late.jobs.work)
  async work(): Promise<void> {
    LateProcessor.started.resolve()
    await LateProcessor.release.promise
    // The closing application must not have reached either of them.
    await new Promise(setImmediate)
    LateProcessor.atTheEnd = { client: this.client.open, queue: !(this.late as unknown as { closed: boolean }).closed }
  }
}

// The job scope: one instance per job of what is bound in it.

const Scoped = queue('scoped', { work: job() })

@Injectable()
@Lifetime(JobScope)
@Profile('scoped')
class ScopedUnit implements OnDestroy {
  static readonly trace: string[] = []
  static #count = 0

  readonly id = ++ScopedUnit.#count

  onDestroy(): void {
    ScopedUnit.trace.push(`destroy ${this.id}`)
  }
}

@Injectable([ScopedUnit, $job()])
@Lifetime(JobScope)
@Profile('scoped')
class ScopedAudit {
  constructor(
    readonly unit: ScopedUnit,
    readonly job: Job,
  ) {}
}

@QueueProcessor(Scoped, [ScopedUnit, ScopedAudit])
@Lifetime(JobScope)
@Profile('scoped')
class ScopedProcessor {
  constructor(
    private readonly unit: ScopedUnit,
    private readonly audit: ScopedAudit,
  ) {}

  @JobHandler(Scoped.jobs.work)
  work(): void {
    ScopedUnit.trace.push(`work ${this.unit.id} ${this.audit.unit.id} ${this.audit.job.id}`)
  }
}

const First = queue('first', { work: job() })
const Second = queue('second', { work: job() })
const seen: string[] = []

@QueueProcessor(First, [$job()])
@Lifetime(JobScope)
@Profile('two')
class FirstProcessor {
  constructor(private readonly job: Job) {}

  @JobHandler(First.jobs.work)
  work(): void {
    seen.push(`first ${this.job.id}`)
  }
}

@QueueProcessor(Second, [$job()])
@Lifetime(JobScope)
@Profile('two')
class SecondProcessor {
  constructor(private readonly job: Job) {}

  @JobHandler(Second.jobs.work)
  work(): void {
    seen.push(`second ${this.job.id}`)
  }
}

@QueueProcessor(Plain)
@Lifetime(JobScope)
@Profile('scoped-events')
class ScopedEventsProcessor {
  @JobHandler(Plain.jobs.work)
  work(): void {}

  @OnWorkerEvent('completed')
  onCompleted(): void {}
}

// Jobs delivered at once, to a singleton processor that takes what is per job through providers.

interface ApartResult {
  job: string | undefined
  same: boolean
  unit: number
  live: boolean
}

const Apart = queue('apart', { work: job<unknown, ApartResult>() })

@Injectable()
@Lifetime(JobScope)
@Profile('apart')
class ApartUnit implements OnDestroy {
  static readonly ended: number[] = []
  static #count = 0

  readonly id = ++ApartUnit.#count
  destroyed = false

  onDestroy(): void {
    this.destroyed = true
    ApartUnit.ended.push(this.id)
  }
}

@Injectable([$i.provide(ApartUnit), $i.provide($job())])
@Profile('apart')
class ApartLedger {
  constructor(
    private readonly units: Provider<ApartUnit>,
    private readonly jobs: Provider<Job>,
  ) {}

  unit(): ApartUnit {
    return this.units.get()
  }

  job(): Job {
    return this.jobs.get()
  }
}

@QueueProcessor(Apart, [ApartLedger])
@Profile('apart')
class ApartProcessor {
  static readonly gates: Record<string, { entered: PromiseWithResolvers<void>; held: PromiseWithResolvers<void> }> = {}

  constructor(private readonly ledger: ApartLedger) {}

  @JobHandler(Apart.jobs.work)
  async work(job: Job): Promise<ApartResult> {
    const gate = ApartProcessor.gates[job.id!]!
    const before = this.ledger.unit()
    gate.entered.resolve()
    await gate.held.promise

    return {
      job: this.ledger.job().id,
      same: this.ledger.unit() === before,
      unit: before.id,
      live: !before.destroyed,
    }
  }
}

// An attempt of a job is a job of its own to the scope.

const Retried = queue('retried', { work: job() })

@Injectable()
@Lifetime(JobScope)
@Profile('retry')
class RetryUnit implements OnDestroy {
  static readonly trace: string[] = []
  static #count = 0

  readonly id = ++RetryUnit.#count

  onDestroy(): void {
    RetryUnit.trace.push(`destroy ${this.id}`)
  }
}

@QueueProcessor(Retried, [RetryUnit])
@Lifetime(JobScope)
@Profile('retry')
class RetryProcessor {
  static readonly error = new Error('first attempt')
  static #calls = 0

  constructor(private readonly unit: RetryUnit) {}

  @JobHandler(Retried.jobs.work)
  async work(): Promise<void> {
    RetryUnit.trace.push(`work ${this.unit.id}`)

    if (++RetryProcessor.#calls === 1) {
      throw RetryProcessor.error
    }
  }
}

class ErrBoom extends Error {}

const Failing = queue('failing', { work: job() })

@Injectable()
@Lifetime(JobScope)
@Profile('scoped-error')
class FailingUnit implements OnDestroy {
  static readonly trace: string[] = []
  static #count = 0

  readonly id = ++FailingUnit.#count

  onDestroy(): void {
    FailingUnit.trace.push(`destroy ${this.id}`)
  }
}

@QueueProcessor(Failing, [FailingUnit])
@Lifetime(JobScope)
@Profile('scoped-error')
class FailingProcessor {
  constructor(private readonly unit: FailingUnit) {}

  @JobHandler(Failing.jobs.work)
  async work(): Promise<void> {
    FailingUnit.trace.push(`work ${this.unit.id}`)
    throw new ErrBoom()
  }

  @OnJobError(ErrBoom)
  onBoom(): void {
    FailingUnit.trace.push(`error ${this.unit.id}`)
  }
}

// A job's frame starts from the root: a request scope open around the delivery is not in it.

const Probed = queue('probed', { work: job<unknown, unknown>() })

@Injectable()
@Lifetime(Scopes.REQUEST)
@Profile('no-request')
class RequestInfo {}

@QueueProcessor(Probed, [$i.provide(RequestInfo)])
@Profile('no-request')
class ProbeProcessor {
  constructor(private readonly info: Provider<RequestInfo>) {}

  @JobHandler(Probed.jobs.work)
  async work(): Promise<unknown> {
    try {
      this.info.get()

      return 'seen'
    } catch (err) {
      return err
    }
  }
}

// The close-order test for the job scope: a job's cleanup held past the start of the close.

const Leased = queue('leased', { work: job() })
const closed: string[] = []

@Injectable()
@Profile('scoped-late')
class LeasePool implements OnDestroy {
  onDestroy(): void {
    closed.push('pool')
  }
}

@Injectable([LeasePool])
@Lifetime(JobScope)
@Profile('scoped-late')
class Lease implements OnDestroy {
  static readonly destroying = deferred()
  static readonly released = deferred()

  constructor(readonly pool: LeasePool) {}

  async onDestroy(): Promise<void> {
    Lease.destroying.resolve()
    await Lease.released.promise
    closed.push('lease')
  }
}

@QueueProcessor(Leased, [Lease])
@Lifetime(JobScope)
@Profile('scoped-late')
class LeasedProcessor {
  constructor(readonly lease: Lease) {}

  @JobHandler(Leased.jobs.work)
  work(): void {}
}

void [
  PlainProcessor,
  Audit,
  ReadyProcessor,
  RequestProcessor,
  ScopedProcessor,
  FirstProcessor,
  SecondProcessor,
  ScopedEventsProcessor,
  ApartProcessor,
  RetryProcessor,
  FailingProcessor,
  ProbeProcessor,
  LeasedProcessor,
]

describe('start', () => {
  it('takes in no work until the application runs', async () => {
    const { app, workers, queueEvents } = application('plain', b => b.queue(Plain))

    await app.bootstrap()
    expect([workers, queueEvents]).toEqual([[], []])

    await app.run()
    expect(workers.map(worker => worker.isRunning())).toEqual([true])
    expect(queueEvents.map(events => events.isRunning())).toEqual([true])

    await app.close()
    expect([...workers, ...queueEvents].map(({ closed }) => closed)).toEqual([true, true])
  })

  it('takes in no work before every component is ready', async () => {
    const { app, workers } = application('ready', b => b.queue(Ready))
    Cache.workersAtBootstrap = () => workers.length

    await app.run()

    expect(Cache.seen).toEqual({ connected: true, workers: 0 })
    expect(workers.map(worker => worker.isRunning())).toEqual([true])
    await app.close()
  })

  it.each<[string, BullMQConfigurer]>([
    ['workers(false)', b => b.workers(false).queue(Plain)],
    ['autorun: false', b => b.defaultWorkerOptions({ autorun: false }).queue(Plain)],
  ])('leaves a worker to be run by hand with %s, and still closes it', async (_case, configure) => {
    const { app, workers, queueEvents } = application('plain', configure)
    await app.run()
    expect(workers).toEqual([])
    expect(queueEvents.map(events => events.isRunning())).toEqual([true])

    void app.container.get($worker(Plain)).run()
    expect(workers.map(worker => worker.isRunning())).toEqual([true])

    await app.close()
    expect(workers.map(({ closed, closes }) => [closed, closes])).toEqual([[true, 1]])
  })

  it('fails for a request-scoped processor, which no job could create', async () => {
    const { app } = application('request', b => b.queue(Plain))

    await expect(app.run()).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('fails for a job-scoped processor that listens to worker events', async () => {
    const { app } = application('scoped-events', b => b.queue(Plain))

    await expect(app.run()).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })
})

describe('jobs', () => {
  it('run on the processor the container built, with their events and their errors', async () => {
    const { app, workers } = application('orders', b => b.queue(Orders))
    await app.run()
    const orders = app.container.get(OrderProcessor)
    const placed = { id: '1', name: 'place', data: { id: 'a' } } as Job

    await expect(workers[0]!.deliver(placed)).resolves.toBe('placed a')
    workers[0]!.emit('completed', placed, 'placed a', 'active')
    await expect(workers[0]!.deliver({ id: '2', name: 'refund', data: {} })).rejects.toBeInstanceOf(ErrRefund)

    expect(orders.trace).toEqual(['place 1', 'completed 1', 'refund 2', 'error 2'])
    await app.close()
  })

  it('get a transient processor of their own, destroyed once each has ended', async () => {
    const { app, workers } = application('transient', b => b.queue(Plain))
    await app.run()
    expect(TransientProcessor.trace).toEqual([])

    await workers[0]!.deliver({ name: 'work' })
    await workers[0]!.deliver({ name: 'work' })
    await app.close()

    expect(TransientProcessor.trace).toEqual(['work 1', 'destroy 1', 'work 2', 'destroy 2'])
  })

  it('reach a queue event handler', async () => {
    const { app, queueEvents } = application('plain', b => b.queue(Plain))
    await app.run()

    queueEvents[0]!.emit('completed', { jobId: '7' }, 'event-id')
    await app.close()

    expect(PlainEvents.completed).toEqual(['7'])
  })

  it('reach a queue event handler with a custom event', async () => {
    const { app, queueEvents } = application('noted', b => b.queue(Plain))
    await app.run()

    queueEvents[0]!.emit('noted', { note: 'a' }, 'event-id')
    await app.close()

    expect(NotedEvents.heard).toEqual([[{ note: 'a' }, 'event-id']])
  })

  it('reach a queue event handler with what the container injects into it', async () => {
    const { app, queueEvents } = application('audit', b => b.queue(Plain))
    await app.run()
    const audit = app.container.get(AuditLog)

    queueEvents[0]!.emit('completed', { jobId: '7' }, 'event-id')
    await app.close()

    expect(audit.completed).toEqual(['7'])
  })

  it('share one job-scoped instance with everything the job resolves, destroyed once the job has ended', async () => {
    const { app, workers } = application('scoped', b => b.queue(Scoped))
    await app.run()

    await workers[0]!.deliver({ id: 'a', name: 'work' })
    await workers[0]!.deliver({ id: 'b', name: 'work' })
    await app.close()

    expect(ScopedUnit.trace).toEqual(['work 1 1 a', 'destroy 1', 'work 2 2 b', 'destroy 2'])
  })

  it('run in the job scope under every BullMQ instance of the application', async () => {
    const a = fakeBullMQ()
    const b = fakeBullMQ()
    const app = createApplication({ profiles: ['two'] })
      .install(BullMQ(x => x.backend(a.classes).connection({ host: 'redis' }).queue(First)))
      .install(BullMQ('second', x => x.backend(b.classes).connection({ host: 'redis' }).queue(Second)))
    await app.run()

    await a.workers[0]!.deliver({ id: '1', name: 'work' })
    await b.workers[0]!.deliver({ id: '2', name: 'work' })
    await app.close()

    expect(seen).toEqual(['first 1', 'second 2'])
  })

  it('delivered at once stay apart, under a singleton processor that takes them through providers', async () => {
    const { app, workers } = application('apart', b => b.queue(Apart))
    await app.run()
    const gates = {
      a: { entered: deferred(), held: deferred() },
      b: { entered: deferred(), held: deferred() },
    }
    Object.assign(ApartProcessor.gates, gates)

    const a = workers[0]!.deliver({ id: 'a', name: 'work' })
    const b = workers[0]!.deliver({ id: 'b', name: 'work' })
    await Promise.all([gates.a.entered.promise, gates.b.entered.promise])

    gates.b.held.resolve()
    const outB = await b
    gates.a.held.resolve()
    const outA = await a
    await app.close()

    expect(outB).toEqual({ job: 'b', same: true, unit: 2, live: true })
    expect(outA).toEqual({ job: 'a', same: true, unit: 1, live: true })
    expect(ApartUnit.ended).toEqual([2, 1])
  })

  it('get a scope of their own for each attempt', async () => {
    const { app, workers } = application('retry', b => b.queue(Retried))
    await app.run()
    // BullMQ builds a new job for a retry; one object for both attempts is the stronger case.
    const retried = { id: '1', name: 'work' }

    await expect(workers[0]!.deliver(retried)).rejects.toBe(RetryProcessor.error)
    await expect(workers[0]!.deliver(retried)).resolves.toBe(undefined)
    await app.close()

    expect(RetryUnit.trace).toEqual(['work 1', 'destroy 1', 'work 2', 'destroy 2'])
  })

  it('run their error method on the instances the handler used, destroyed after it', async () => {
    const { app, workers } = application('scoped-error', b => b.queue(Failing))
    await app.run()

    await Promise.allSettled([workers[0]!.deliver({ id: '1', name: 'work' })])
    await app.close()

    expect(FailingUnit.trace).toEqual(['work 1', 'error 1', 'destroy 1'])
  })

  it('do not see a request scope they were delivered under', async () => {
    const { app, workers } = application('no-request', b => b.queue(Probed))
    await app.run()
    const requests = app.container.get(Keys.kRequestScopeManager)

    const result = await requests.run(() => workers[0]!.deliver({ id: '1', name: 'work' }))
    await app.close()

    expect(result).toBeInstanceOf(ErrOutOfScope)
  })
})

describe('close', () => {
  it('keeps what a running job uses until the job has ended, its queue included', async () => {
    const { app, queues, workers } = application('late', b => b.queue(Late))
    await app.run()
    const running = workers[0]!.deliver({ name: 'work' })
    await LateProcessor.started.promise

    const closing = app.close()
    LateProcessor.release.resolve()
    await Promise.all([running, closing])

    expect(LateProcessor.atTheEnd).toEqual({ client: true, queue: true })
    expect(queues[0]!.closed).toBe(true)
  })

  it("waits for a job's cleanup before it destroys the singletons the job used", async () => {
    const { app, workers } = application('scoped-late', b => b.queue(Leased))
    await app.run()
    const running = workers[0]!.deliver({ id: '1', name: 'work' })
    await Lease.destroying.promise

    const closing = app.close()
    await vi.waitFor(() => expect(workers[0]!.closes).toBe(1))
    expect(closed).toEqual([])

    Lease.released.resolve()
    await Promise.all([running, closing])

    expect(closed).toEqual(['lease', 'pool'])
  })
})
