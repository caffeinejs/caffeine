import { createApplication } from '@caffeinejs/application'
import { Injectable, Lifetime, type OnBootstrap, type OnDestroy, Profile, Scopes } from '@caffeinejs/di'
import type { Job } from 'bullmq'
import { describe, expect, it } from 'vitest'

import { deferred, fakeBullMQ } from '../bullmq.testkit.js'
import { job, queue, type TypedQueue } from '../contract.js'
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

const Plain = queue('plain', { work: job() })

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

@QueueProcessor(Ready, { dependencies: [Cache] })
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

@QueueProcessor(Late, { dependencies: [LateClient, $queue(Late)] })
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

void [PlainProcessor, Audit, ReadyProcessor, RequestProcessor]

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

  it('reach a queue event handler with what the container injects into it', async () => {
    const { app, queueEvents } = application('audit', b => b.queue(Plain))
    await app.run()
    const audit = app.container.get(AuditLog)

    queueEvents[0]!.emit('completed', { jobId: '7' }, 'event-id')
    await app.close()

    expect(audit.completed).toEqual(['7'])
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
})
