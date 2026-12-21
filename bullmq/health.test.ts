import { createApplication } from '@caffeinejs/application'
import { HealthIndicator, HealthRegistry } from '@caffeinejs/application/health'
import { newNoopLogger } from '@caffeinejs/application/logger'
import { Profile } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it, vi } from 'vitest'

import { FakeFlowProducer, FakeQueue, FakeQueueEventsProducer, FakeWorker, fakeBullMQ } from './bullmq.testkit.js'
import { job, queue } from './contract.js'
import { OnQueueEvent, QueueEventsHandler } from './decorators/index.js'
import { BullMQ } from './feature.js'
import { BullMQHealthIndicator } from './health.js'
import { IFlowProducer, IQueue, IQueueEvents } from './tokens.js'

const Emails = queue('emails', { welcome: job() })

@QueueEventsHandler(Emails)
@Profile('health-events')
class EmailEvents {
  @OnQueueEvent('completed')
  onCompleted(): void {}
}
void EmailEvents

function worker({ running = true, paused = false } = {}): FakeWorker {
  const fake = new FakeWorker('emails', async () => undefined, {})
  fake.paused = paused
  if (running) {
    void fake.run()
  }

  return fake
}

function unreachable<T extends { backendAnswer: () => Promise<boolean> }>(fake: T, failure = new Error('refused')): T {
  fake.backendAnswer = () => Promise.reject(failure)
  return fake
}

interface Opened {
  workers?: FakeWorker[]
  queues?: FakeQueue[]
  flowProducers?: FakeFlowProducer[]
  queueEventsProducers?: FakeQueueEventsProducer[]
}

/** What the readiness probe makes of an instance that opened these objects. */
async function readiness(
  { workers = [], queues = [], flowProducers = [], queueEventsProducers = [] }: Opened = {},
  flowProducer = true,
) {
  const indicator = new BullMQHealthIndicator(
    {
      startedWorkers: () => workers,
      queues: () => queues,
      flowProducers: () => flowProducers,
      queueEventsProducers: () => queueEventsProducers,
    } as never,
    { label: 'bullmq' },
    { flowProducer },
  )
  const registry = new HealthRegistry(
    { get: () => [indicator] },
    { indicatorTimeout: 10 * Second, probeDeadline: 10 * Second, cacheTTL: 0 },
    newNoopLogger(),
  )
  const { outcomes } = await registry.evaluate('readiness')

  return outcomes.map(({ name, status, data }) => ({ name, status, data }))
}

describe('BullMQHealthIndicator', () => {
  it('is up while every worker runs and reaches its store', async () => {
    await expect(readiness({ workers: [worker(), worker()] })).resolves.toEqual([
      { name: 'bullmq', status: 'up', data: { workers: 2, queues: 0, flowProducers: 0, queueEventsProducers: 0 } },
    ])
  })

  it('is up for an instance that opened nothing: nobody injected its objects', async () => {
    await expect(readiness()).resolves.toEqual([
      { name: 'bullmq', status: 'up', data: { workers: 0, queues: 0, flowProducers: 0, queueEventsProducers: 0 } },
    ])
  })

  it('reads the store once through each worker, queue, flow producer and queue events producer, and counts them', async () => {
    const opened = { workers: [worker()], queues: [new FakeQueue('emails', {}), new FakeQueue('media', {})] }
    const flowProducers = [new FakeFlowProducer('flow', {})]
    const queueEventsProducers = [new FakeQueueEventsProducer('emails', {})]
    const fakes = [...opened.workers, ...opened.queues, ...flowProducers, ...queueEventsProducers]
    for (const fake of fakes) {
      fake.backendAnswer = vi.fn(async () => false)
    }

    await expect(readiness({ ...opened, flowProducers, queueEventsProducers })).resolves.toEqual([
      { name: 'bullmq', status: 'up', data: { workers: 1, queues: 2, flowProducers: 1, queueEventsProducers: 1 } },
    ])
    expect(fakes.map(({ backendAnswer }) => vi.mocked(backendAnswer).mock.calls.length)).toEqual([1, 1, 1, 1, 1])
  })

  it('is down when a queue cannot reach its store, in a process that starts no worker', async () => {
    await expect(readiness({ queues: [unreachable(new FakeQueue('emails', {}))] })).resolves.toMatchObject([
      { status: 'down' },
    ])
  })

  it('is down when the flow producer cannot reach its store', async () => {
    await expect(readiness({ flowProducers: [unreachable(new FakeFlowProducer('flow', {}))] })).resolves.toMatchObject([
      { status: 'down' },
    ])
  })

  it('is down when a queue events producer cannot reach its store', async () => {
    await expect(
      readiness({ queueEventsProducers: [unreachable(new FakeQueueEventsProducer('emails', {}))] }),
    ).resolves.toMatchObject([{ status: 'down' }])
  })

  it('leaves the flow producer out when asked, for a store whose access rules deny its key', async () => {
    const opened = { workers: [worker()], queues: [new FakeQueue('emails', {})] }
    for (const fake of [...opened.workers, ...opened.queues]) {
      fake.backendAnswer = vi.fn(async () => false)
    }
    const denied = unreachable(new FakeFlowProducer('flow', {}))

    await expect(readiness({ ...opened, flowProducers: [denied] }, false)).resolves.toEqual([
      { name: 'bullmq', status: 'up', data: { workers: 1, queues: 1, flowProducers: 0, queueEventsProducers: 0 } },
    ])
    expect(
      [...opened.workers, ...opened.queues].map(({ backendAnswer }) => vi.mocked(backendAnswer).mock.calls.length),
    ).toEqual([1, 1])
  })

  it('is up for a paused worker: somebody paused it', async () => {
    await expect(readiness({ workers: [worker({ running: false, paused: true })] })).resolves.toMatchObject([
      { status: 'up' },
    ])
  })

  it('is down and names the queue whose worker stopped', async () => {
    await expect(readiness({ workers: [worker(), worker({ running: false })] })).resolves.toEqual([
      { name: 'bullmq', status: 'down', data: { stopped: ['emails'] } },
    ])
  })

  it('is down when a worker cannot reach its store', async () => {
    await expect(readiness({ workers: [worker(), unreachable(worker())] })).resolves.toMatchObject([{ status: 'down' }])
  })

  it('checks a queue of the application once something injects it', async () => {
    const { classes, queues } = fakeBullMQ()
    const app = createApplication().install(
      BullMQ(b => b.backend(classes).connection({ host: 'a' }).workers(false).queue(Emails).health()),
    )
    await app.bootstrap()
    const [indicator] = app.container.getMany(HealthIndicator)
    const { signal } = new AbortController()

    await expect(indicator!.check(signal)).resolves.toEqual({
      status: 'up',
      data: { workers: 0, queues: 0, flowProducers: 0, queueEventsProducers: 0 },
    })

    app.container.get(IQueue(Emails))
    const failure = new Error('connection refused')
    unreachable(queues[0]!, failure)

    await expect(indicator!.check(signal)).rejects.toBe(failure)
    await app.close()
  })

  it('reads nothing through queue events, whose connection a blocking read holds', async () => {
    const { classes, queueEvents } = fakeBullMQ()
    const app = createApplication({ profiles: ['health-events'] }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'a' }).workers(false).queue(Emails).health()),
    )
    await app.run()
    app.container.get(IQueueEvents(Emails))
    expect(queueEvents).toHaveLength(2)
    queueEvents.forEach(events => unreachable(events))
    const [indicator] = app.container.getMany(HealthIndicator)

    await expect(indicator!.check(new AbortController().signal)).resolves.toEqual({
      status: 'up',
      data: { workers: 0, queues: 0, flowProducers: 0, queueEventsProducers: 0 },
    })
    await app.close()
  })

  it.each([
    { health: true, flowProducers: 1 },
    { health: {}, flowProducers: 1 },
    { health: { flowProducer: false }, flowProducers: 0 },
  ])(
    'checks the flow producer of the application unless told otherwise: health($health)',
    async ({ health, flowProducers: checked }) => {
      const { classes, flowProducers, queues } = fakeBullMQ()
      const app = createApplication().install(
        BullMQ(b => b.backend(classes).connection({ host: 'a' }).workers(false).queue(Emails).health(health)),
      )
      await app.bootstrap()
      app.container.get(IQueue(Emails))
      app.container.get(IFlowProducer())
      const [indicator] = app.container.getMany(HealthIndicator)
      const { signal } = new AbortController()

      await expect(indicator!.check(signal)).resolves.toEqual({
        status: 'up',
        data: { workers: 0, queues: 1, flowProducers: checked, queueEventsProducers: 0 },
      })

      const failure = new Error('refused')
      unreachable(flowProducers[0]!, failure)
      if (checked === 0) {
        await expect(indicator!.check(signal)).resolves.toMatchObject({ status: 'up' })
        unreachable(queues[0]!, failure)
      }
      await expect(indicator!.check(signal)).rejects.toBe(failure)
      await app.close()
    },
  )

  it('stays out of the application when turned off, as a flag from the configuration may do', async () => {
    const { classes } = fakeBullMQ()
    const app = createApplication()
      .install(BullMQ(b => b.backend(classes).connection({ host: 'a' }).health(false)))
      .install(BullMQ('reports', b => b.backend(classes).connection({ host: 'b' }).health(true)))
    await app.bootstrap()

    expect(app.container.getMany(HealthIndicator).map(({ name }) => name)).toEqual(['bullmq:reports'])
    await app.close()
  })

  it('joins the application only when asked, under the name of its instance', async () => {
    const { classes } = fakeBullMQ()
    const app = createApplication()
      .install(BullMQ(b => b.backend(classes).connection({ host: 'a' }).queue(Emails)))
      .install(BullMQ('reports', b => b.backend(classes).connection({ host: 'b' }).health()))
    await app.bootstrap()

    const indicators = app.container.getMany(HealthIndicator)

    expect(indicators.map(({ name }) => name)).toEqual(['bullmq:reports'])
    await app.close()
  })
})
