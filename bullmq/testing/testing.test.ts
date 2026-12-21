import { createApplication } from '@caffeinejs/application'
import { up } from '@caffeinejs/application/health'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it, onTestFinished } from 'vitest'

import { event, job, queue } from '../contract.js'
import { BullMQ, type BullMQConfigurer } from '../feature.js'
import { flow } from '../flow.js'
import { BullMQHealthIndicator } from '../health.js'
import { IFlowProducer, IQueue, IQueueEvents, IQueueEventsProducer } from '../tokens.js'
import { fakeBullMQ, FakeQueue, FakeQueueEventsProducer, FakeWorker } from './testing.js'

const Emails = queue(
  'emails',
  { welcome: job<{ userID: string }, string>() },
  { events: { sent: event<{ to: string }>() } },
)

/** A running application on the fakes, closed when the test ends. */
async function run(configure: BullMQConfigurer = () => {}) {
  const bull = fakeBullMQ()
  const app = createApplication().install(
    BullMQ((b, kit) => {
      b.backend(bull.classes).connection({ host: 'unused' }).queue(Emails)
      configure(b, kit)
    }),
  )
  await app.run()
  onTestFinished(() => app.close())

  return { app, ...bull }
}

describe('an application on fakeBullMQ()', () => {
  it('keeps the jobs a producer adds, numbered from 1 in the order added', async () => {
    const { app, queues } = await run()
    const emails = app.container.get(IQueue(Emails))

    const first = await emails.add('welcome', { userID: '1' }, { delay: 1 * Second })
    const bulk = await emails.addBulk([
      { name: 'welcome', data: { userID: '2' } },
      { name: 'welcome', data: { userID: '3' }, opts: { jobId: 'third', attempts: 3 } },
    ])

    expect([first.id, bulk.map(({ id }) => id)]).toEqual(['1', ['2', 'third']])
    expect(queues[0]!.jobs).toEqual([
      { id: '1', name: 'welcome', data: { userID: '1' }, opts: { delay: 1 * Second } },
      { id: '2', name: 'welcome', data: { userID: '2' }, opts: {} },
      { id: 'third', name: 'welcome', data: { userID: '3' }, opts: { jobId: 'third', attempts: 3 } },
    ])
  })

  it('gives a job the id its producer chose', async () => {
    const { app, queues } = await run()
    const emails = app.container.get(IQueue(Emails))

    await emails.add('welcome', { userID: '1' }, { jobId: 'signup-1' })

    expect(queues[0]!.jobs[0]!.id).toBe('signup-1')
  })

  it('keeps a job scheduler and adds no job for it', async () => {
    const { app, queues } = await run()
    const emails = app.container.get(IQueue(Emails))

    const next = await emails.upsertJobScheduler(
      'nightly',
      { pattern: '0 0 * * *' },
      { name: 'welcome', data: { userID: '1' }, opts: { attempts: 3 } },
    )

    expect(next).toEqual({ id: 'repeat:nightly', name: 'welcome', data: { userID: '1' }, opts: { attempts: 3 } })
    expect(queues[0]!.schedulers).toEqual([
      {
        id: 'nightly',
        repeat: { pattern: '0 0 * * *' },
        template: { name: 'welcome', data: { userID: '1' }, opts: { attempts: 3 } },
      },
    ])
    expect(queues[0]!.jobs).toEqual([])
  })

  it("runs an added job on the application's handler", async () => {
    const { app, queues, workers } = await run(b =>
      b.worker(Emails, { welcome: async job => `hello ${job.data.userID}` }),
    )
    await app.container.get(IQueue(Emails)).add('welcome', { userID: '1' })

    await expect(workers[0]!.deliver(queues[0]!.jobs[0]!)).resolves.toBe('hello 1')
  })

  it('keeps the flows a producer adds', async () => {
    const { app, flowProducers } = await run()
    const node = flow(Emails.jobs.welcome, { userID: '1' })
    const producer = app.container.get(IFlowProducer())

    await producer.add(node)
    await producer.addBulk([node, node])

    expect(flowProducers[0]!.calls).toEqual([
      { method: 'add', flows: [node] },
      { method: 'addBulk', flows: [node, node] },
    ])
  })

  it('keeps the custom events a producer publishes', async () => {
    const { app, queueEventsProducers } = await run()

    await app.container.get(IQueueEventsProducer(Emails)).publishEvent({ eventName: 'sent', to: 'ada@example.com' })

    expect(queueEventsProducers[0]!.published).toEqual([{ eventName: 'sent', to: 'ada@example.com' }])
  })

  it('runs the queue events the application injects, and closes them with it', async () => {
    const { app, queueEvents } = await run()

    const events = app.container.get(IQueueEvents(Emails))

    expect(queueEvents).toHaveLength(1)
    expect(events).toBe(queueEvents[0])
    expect(queueEvents[0]!.isRunning()).toBe(true)

    await app.close()
    expect(queueEvents[0]!.closed).toBe(true)
  })
})

describe('the fakes by themselves', () => {
  it('a worker aborts its running job when it cancels', async () => {
    const started = Promise.withResolvers<void>()
    const worker = new FakeWorker(
      'emails',
      (_job, _token, signal) =>
        new Promise(resolve => {
          signal!.addEventListener('abort', () => resolve(signal!.reason))
          started.resolve()
        }),
      {},
    )
    const running = worker.deliver({ name: 'welcome' })
    await started.promise

    worker.cancelAllJobs('stopping')

    await expect(running).resolves.toBe('stopping')
  })

  it('a worker closes only once the job it is running has ended', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const worker = new FakeWorker(
      'emails',
      async () => {
        started.resolve()
        await held.promise
      },
      {},
    )
    void worker.deliver({ name: 'welcome' })
    await started.promise

    const closing = worker.close()
    await new Promise(setImmediate)
    expect(worker.closed).toBe(false)

    held.resolve()
    await closing
    expect(worker.closed).toBe(true)
  })

  it('an instance that opened them reports ready', async () => {
    const worker = new FakeWorker('emails', async () => undefined, {})
    void worker.run()
    onTestFinished(() => worker.close())
    const indicator = new BullMQHealthIndicator(
      {
        startedWorkers: () => [worker],
        queues: () => [new FakeQueue('emails', {})],
        flowProducers: () => [],
        queueEventsProducers: () => [new FakeQueueEventsProducer('emails', {})],
      } as never,
      { label: 'bullmq' },
      { flowProducer: true },
    )

    await expect(indicator.check()).resolves.toEqual(
      up({ workers: 1, queues: 1, flowProducers: 0, queueEventsProducers: 1 }),
    )
  })
})
