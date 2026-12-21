import { createApplication } from '@caffeinejs/application'
import { $i, ErrNoResolutionForKey, ErrScopeMismatch, Injectable, Profile, Scopes, token } from '@caffeinejs/di'
import { type Duration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'
import { FlowProducer, Queue, QueueEventsProducer, type Telemetry, WaitingError, Worker } from 'bullmq'
import type { Redis } from 'ioredis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { fakeBullMQ } from './bullmq.testkit.js'
import { job, queue } from './contract.js'
import { OnQueueEvent, QueueEventsHandler } from './decorators/index.js'
import { ErrBullMQConfiguration, ErrBullMQUnknownJob } from './errors.js'
import { BullMQ, type BullMQConfigurer } from './feature.js'
import { RecordingLogger } from './log.testkit.js'
import { IFlowProducer, IQueue, IQueueEvents, IQueueEventsProducer, IWorker } from './tokens.js'

const Emails = queue('emails', { welcome: job<{ userID: string }>() })
const connection = { host: 'redis.example.com' }

/** An application on fake BullMQ classes, readied but taking in no work. */
async function boot(configure: BullMQConfigurer, options: Parameters<typeof createApplication>[0] = {}) {
  const bull = fakeBullMQ()
  const app = createApplication(options).install(
    BullMQ((b, kit) => {
      b.backend(bull.classes)
      configure(b, kit)
    }),
  )
  await app.bootstrap()

  return { app, ...bull }
}

async function refusal(configure: BullMQConfigurer): Promise<unknown> {
  return boot(configure).then(
    () => undefined,
    (error: unknown) => error,
  )
}

describe('a wrong setting fails start-up', () => {
  const Copy = queue('emails', { welcome: job() })

  it.each<[string, BullMQConfigurer]>([
    ['no connection at all', b => b.queue(Emails)],
    ['an empty connection block', b => b.config({ connection: {} })],
    ['a connection block that names no server', b => b.config({ connection: { password: 'secret', tls: true } })],
    ['a queue registered twice', b => b.connection(connection).queue(Emails).queue(Emails)],
    ['two contracts of one name', b => b.connection(connection).queue(Emails).queue(Copy)],
    ['a worker of a queue not registered here', b => b.connection(connection).worker(Emails, { welcome: () => {} })],
    ['a drain timeout of nothing', b => b.connection(connection).drainTimeout(0)],
    ['a drain timeout that is not a number', b => b.connection(connection).drainTimeout(Number.NaN)],
    ['a drain timeout a timer cannot hold', b => b.connection(connection).drainTimeout(MAX_TIMER_DELAY + 1)],
  ])('%s', async (_case, configure) => {
    const error = await refusal(configure)

    expect(error).toBeInstanceOf(ErrBullMQConfiguration)
    expect((error as ErrBullMQConfiguration).code).toBe('ERR_BULLMQ_CONFIGURATION')
  })

  it('never prints the credentials it was given', async () => {
    const error = await refusal(b => b.config({ connection: { password: 'hunter2' } }))

    expect((error as Error).message).not.toContain('hunter2')
  })
})

describe('connection', () => {
  it('comes from the configuration block, with TLS as ioredis takes it and nothing undefined', async () => {
    const { app, queues } = await boot(b =>
      b
        .config({ connection: { host: 'redis', password: 'secret', port: undefined, tls: true }, prefix: 'staging' })
        .queue(Emails),
    )

    app.container.get(IQueue(Emails))

    expect(queues[0]!.opts).toStrictEqual({
      connection: { host: 'redis', password: 'secret', tls: {} },
      prefix: 'staging',
      defaultJobOptions: {},
    })
    await app.close()
  })

  it('connects without TLS when the block turns it off', async () => {
    const { app, queues } = await boot(b =>
      b.config({ connection: { url: 'redis://redis', tls: false } }).queue(Emails),
    )

    app.container.get(IQueue(Emails))

    expect(queues[0]!.opts.connection).toStrictEqual({ url: 'redis://redis' })
    await app.close()
  })

  it('is resolved from the container when given as a key', async () => {
    const client = {} as Redis
    const kRedis = token<Redis>(Symbol('redis'))
    const { app, queues } = await boot((b, { container }) => {
      container.bind(kRedis, t => t.toValue(client))
      b.connection(kRedis, { skipVersionCheck: true }).queue(Emails)
    })

    app.container.get(IQueue(Emails))

    expect(queues[0]!.opts.connection).toBe(client)
    expect(queues[0]!.opts.skipVersionCheck).toBe(true)
    await app.close()
  })

  it.each([
    ['transient', Scopes.TRANSIENT],
    ['refreshable', Scopes.REFRESH],
  ])('refuses a %s client, which the instance would keep for good', async (_scope, scope) => {
    const kRedis = token<Redis>(Symbol('redis'))
    const error = await refusal((b, { container }) => {
      container.bind(kRedis, t => t.toFunction(() => ({}) as Redis).lifetime(scope))
      b.connection(kRedis).queue(Emails)
    })

    expect(error).toBeInstanceOf(ErrScopeMismatch)
    expect((error as ErrScopeMismatch).code).toBe('ERR_SCOPE_MISMATCH')
  })

  it("fails start-up with the container's own error when nothing is bound to its key", async () => {
    const error = await refusal(b => b.connection(token<Redis>(Symbol('missing'))))

    expect(error).toMatchObject({
      code: 'ERR_UNRESOLVABLE_DEPENDENCIES',
      errors: [expect.any(ErrNoResolutionForKey)],
    })
  })

  it('may be a client bound to an async factory, wherever it is bound', async () => {
    const client = {} as Redis
    const kRedis = token<Redis>(Symbol('redis'))
    const kWarmed = token<{ queue: unknown }>(Symbol('warmed'))
    const { app, queues } = await boot((b, { container }) => {
      // The component that needs the queue while the container starts comes before the client the queue needs.
      container.bind(kWarmed, t => t.toAsyncFactory(async emails => ({ queue: emails }), [IQueue(Emails)]))
      container.bind(kRedis, t => t.toAsyncFactory(async () => client))
      b.connection(kRedis).queue(Emails)
    })

    expect(app.container.get(kWarmed).queue).toBe(queues[0])
    expect(queues[0]!.opts.connection).toBe(client)
    await app.close()
  })
})

describe('settings', () => {
  it('written in code win over the configuration block', async () => {
    const { app, queues, workers } = await boot(b =>
      b
        .config({ connection: { host: 'from-config' }, prefix: 'from-config', workers: true })
        .connection(connection)
        .prefix('from-code')
        .workers(false)
        .queue(Emails)
        .worker(Emails, { welcome: () => {} }),
    )
    app.container.get(IQueue(Emails))
    await app.run()

    expect(queues[0]!.opts).toMatchObject({ connection, prefix: 'from-code' })
    expect(workers).toEqual([])
    await app.close()
  })

  it.each<[string, BullMQConfigurer, Duration]>([
    ['20 seconds by default', () => undefined, 20 * Second],
    ['as long as the configuration block says', b => b.config({ drainTimeout: 3 * Second }), 3 * Second],
    ['as long as code says, over the block', b => b.config({ drainTimeout: 1 }).drainTimeout(5 * Second), 5 * Second],
  ])('wait for running jobs %s', async (_case, configure, timeout) => {
    const { app, workers } = await boot((b, kit) => {
      configure(b, kit)
      b.connection(connection)
        .queue(Emails)
        .worker(Emails, {
          welcome: (_job, _token, signal) =>
            new Promise((_resolve, reject) => {
              signal!.addEventListener('abort', () => reject(new Error('aborted')))
            }),
        })
    })
    await app.run()
    const running = workers[0]!.deliver({ name: 'welcome', moveToWait: async () => 0 })
    const requeued = expect(running).rejects.toBeInstanceOf(WaitingError)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => void vi.useRealTimers())

    const closing = app.close()
    await vi.advanceTimersByTimeAsync(timeout - 1)
    expect(workers[0]!.cancelled).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(workers[0]!.cancelled).toHaveLength(1)
    await Promise.all([requeued, closing])
  })

  it('abort the running jobs 2 seconds before the shutdown timeout ends, when that is sooner than the drain timeout', async () => {
    const bull = fakeBullMQ()
    const app = createApplication()
      .shutdown(s => s.drainDelay(0).shutdownTimeout(10 * Second))
      .install(
        BullMQ(b =>
          b
            .backend(bull.classes)
            .connection(connection)
            .queue(Emails)
            .worker(Emails, {
              welcome: (_job, _token, signal) =>
                new Promise((_resolve, reject) => {
                  signal!.addEventListener('abort', () => reject(new Error('aborted')))
                }),
            }),
        ),
      )
    await app.run()
    const running = bull.workers[0]!.deliver({ name: 'welcome', moveToWait: async () => 0 })
    const requeued = expect(running).rejects.toBeInstanceOf(WaitingError)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    onTestFinished(() => void vi.useRealTimers())

    const closing = app.close()
    await vi.advanceTimersByTimeAsync(8 * Second - 1)
    expect(bull.workers[0]!.cancelled).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(bull.workers[0]!.cancelled).toHaveLength(1)
    await Promise.all([requeued, closing])
  })

  it('start no worker when the configuration block says so', async () => {
    const { app, workers } = await boot(b =>
      b
        .config({ workers: false })
        .connection(connection)
        .queue(Emails)
        .worker(Emails, { welcome: () => {} }),
    )
    await app.run()

    expect(workers).toEqual([])
    await app.close()
  })

  it('reach the worker: its handlers, its options, the wrappers and the permanent errors', async () => {
    class ErrBounced extends Error {}
    const wrapped: string[] = []
    const { app, workers } = await boot(b =>
      b
        .connection(connection)
        .defaultWorkerOptions({ concurrency: 2, lockDuration: 60_000 })
        .queue(Emails)
        .worker(Emails, { welcome: ({ data }) => Promise.reject(new ErrBounced(data.userID)) }, { concurrency: 5 })
        .around(next => async (...args) => {
          wrapped.push(args[0].name)
          return next(...args)
        })
        .notRetryable(ErrBounced),
    )
    await app.run()

    const error = await workers[0]!.deliver({ name: 'welcome', data: { userID: '1' } }).catch((e: unknown) => e)

    expect(workers[0]!.opts).toMatchObject({ concurrency: 5, lockDuration: 60_000 })
    expect(wrapped).toEqual(['welcome'])
    expect((error as Error).cause).toBeInstanceOf(ErrBounced)
    await app.close()
  })

  it('reach every object: the telemetry, and the job options under those of the queue', async () => {
    const telemetry = {} as Telemetry
    const { app, queues, workers, flowProducers } = await boot(b =>
      b
        .connection(connection)
        .telemetry(telemetry)
        .defaultJobOptions({ attempts: 3, removeOnComplete: true })
        .queue(Emails, { defaultJobOptions: { attempts: 5 } })
        .worker(Emails, { welcome: () => {} }),
    )
    const { container } = app
    container.get(IQueue(Emails))
    container.get(IWorker(Emails))
    container.get(IFlowProducer())

    expect(queues[0]!.opts.defaultJobOptions).toEqual({ attempts: 5, removeOnComplete: true })
    expect(queues[0]!.opts.telemetry).toBe(telemetry)
    expect(workers[0]!.opts.telemetry).toBe(telemetry)
    expect(flowProducers[0]!.opts.telemetry).toBe(telemetry)
    await app.close()
  })

  it('takes the telemetry from the container when given its key, for every object that takes it', async () => {
    const telemetry = {} as Telemetry
    const kOwn = token<Telemetry>(Symbol('telemetry'))
    const { app, queues, workers, flowProducers } = await boot((b, { container }) => {
      container.bind(kOwn, t => t.toValue(telemetry))
      b.connection(connection)
        .telemetry(kOwn)
        .queue(Emails)
        .worker(Emails, { welcome: () => {} })
    })
    const { container } = app
    container.get(IQueue(Emails))
    container.get(IWorker(Emails))
    container.get(IFlowProducer())

    expect(queues[0]!.opts.telemetry).toBe(telemetry)
    expect(workers[0]!.opts.telemetry).toBe(telemetry)
    expect(flowProducers[0]!.opts.telemetry).toBe(telemetry)
    await app.close()
  })

  it('takes the telemetry from the container when given a class it is bound under', async () => {
    class AppTelemetry implements Telemetry {
      tracer = {} as Telemetry['tracer']
      contextManager = {} as Telemetry['contextManager']
    }
    const { app, queues } = await boot((b, { container }) => {
      container.bind(AppTelemetry, t => t.toSelf().lifetime(Scopes.SINGLETON))
      b.connection(connection).telemetry(AppTelemetry).queue(Emails)
    })
    const bound = app.container.get(AppTelemetry)
    app.container.get(IQueue(Emails))

    expect(queues[0]!.opts.telemetry).toBe(bound)
    await app.close()
  })

  it("fails start-up with the container's own error when nothing is bound to the telemetry key", async () => {
    const error = await refusal(b => b.connection(connection).telemetry(token<Telemetry>(Symbol('missing'))))

    expect(error).toMatchObject({ code: 'ERR_UNRESOLVABLE_DEPENDENCIES', errors: [expect.any(ErrNoResolutionForKey)] })
  })

  it('refuses a transient telemetry, which the instance would keep for good', async () => {
    const kOwn = token<Telemetry>(Symbol('telemetry'))
    const error = await refusal((b, { container }) => {
      container.bind(kOwn, t => t.toFunction(() => ({}) as Telemetry).lifetime(Scopes.TRANSIENT))
      b.connection(connection).telemetry(kOwn)
    })

    expect(error).toBeInstanceOf(ErrScopeMismatch)
    expect((error as ErrScopeMismatch).code).toBe('ERR_SCOPE_MISMATCH')
  })

  it('run no handler the contract does not name, such as one left behind when its job was removed', async () => {
    const retired: string[] = []
    const handlers = { welcome: () => undefined, farewell: () => void retired.push('farewell') }
    const { app, workers } = await boot(b => b.connection(connection).queue(Emails).worker(Emails, handlers))
    await app.run()

    await expect(workers[0]!.deliver({ name: 'farewell' })).rejects.toBeInstanceOf(ErrBullMQUnknownJob)
    expect(retired).toEqual([])
    await app.close()
  })

  it('hand out the queue, the worker, the flow producer and the queue events producer of BullMQ itself when no backend is given', async () => {
    const app = createApplication({ logger: false }).install(
      // Nothing listens there, and it gives up at once: constructing the objects is all the test needs.
      BullMQ(b =>
        b
          .connection({ host: '127.0.0.1', port: 1, retryStrategy: () => null })
          .queue(Emails)
          .worker(Emails, { welcome: () => {} }),
      ),
    )
    await app.bootstrap()
    const { container } = app

    expect(container.get(IQueue(Emails))).toBeInstanceOf(Queue)
    expect(container.get(IWorker(Emails))).toBeInstanceOf(Worker)
    expect(container.get(IFlowProducer())).toBeInstanceOf(FlowProducer)
    expect(container.get(IQueueEventsProducer(Emails))).toBeInstanceOf(QueueEventsProducer)
    await app.close()
  })

  it('hand BullMQ a sandbox file as it is', async () => {
    const file = new URL('file:///media.cjs')
    const { app, workers } = await boot(b =>
      b.connection(connection).queue(Emails).worker(Emails, file, { useWorkerThreads: true }),
    )
    await app.run()

    expect(workers[0]!.processor).toBe(file)
    expect(workers[0]!.opts).toMatchObject({ useWorkerThreads: true })
    await app.close()
  })
})

describe('bindings', () => {
  it('hand out the instance objects, each created once and only when something needs it', async () => {
    const { app, queues, workers, queueEvents, flowProducers } = await boot(b =>
      b
        .connection(connection)
        .queue(Emails)
        .worker(Emails, { welcome: () => {} }),
    )
    expect([queues, workers, queueEvents, flowProducers]).toEqual([[], [], [], []])

    const { container } = app
    expect(container.get(IQueue(Emails))).toBe(queues[0])
    expect(container.get(IQueue(Emails))).toBe(queues[0])
    expect(container.get(IWorker(Emails))).toBe(workers[0])
    expect(container.get(IQueueEvents(Emails))).toBe(queueEvents[0])
    expect(container.get(IQueueEvents(Emails))).toBe(queueEvents[0])
    expect(container.get(IFlowProducer())).toBe(flowProducers[0])
    expect(container.get(IFlowProducer())).toBe(flowProducers[0])
    expect([queues.length, workers.length, queueEvents.length, flowProducers.length]).toEqual([1, 1, 1, 1])

    await app.close()
    expect([...queues, ...workers, ...queueEvents, ...flowProducers].map(({ closed }) => closed)).toEqual([
      true,
      true,
      true,
      true,
    ])
  })

  it('hand out the events producer only when something injects it, and close it with the application', async () => {
    const { app, queueEventsProducers } = await boot(b => b.connection(connection).queue(Emails))
    await app.run()
    expect(queueEventsProducers).toEqual([])

    const producer = app.container.get(IQueueEventsProducer(Emails))

    expect(app.container.get(IQueueEventsProducer(Emails))).toBe(producer)
    expect(queueEventsProducers).toHaveLength(1)
    await app.close()
    expect(queueEventsProducers[0]!.closes).toBe(1)
  })

  it('hand out queue events that run by themselves, where no worker starts and before run()', async () => {
    const { app, queueEvents } = await boot(b =>
      b
        .connection(connection)
        .workers(false)
        .queue(Emails, { queueEvents: { lastEventId: '0' } }),
    )

    expect(app.container.get(IQueueEvents(Emails))).toBe(queueEvents[0])
    expect(queueEvents[0]!.isRunning()).toBe(true)
    expect(queueEvents[0]!.opts.lastEventId).toBe('0')

    await app.close()
    expect(queueEvents[0]!.closed).toBe(true)
  })

  it("hand out queue events of their own, never a handler class's, whose cursor is its own", async () => {
    @QueueEventsHandler(Emails, { queueEvents: { lastEventId: '7' } })
    @Profile('builder-handler')
    class EmailEvents {
      @OnQueueEvent('completed')
      onCompleted(): void {}
    }
    void EmailEvents
    const { app, queueEvents } = await boot(b => b.connection(connection).queue(Emails), {
      profiles: ['builder-handler'],
    })
    await app.run()

    const injected: unknown = app.container.get(IQueueEvents(Emails))

    expect(queueEvents).toHaveLength(2)
    expect(queueEvents.filter(events => events !== injected).map(({ opts }) => opts.lastEventId)).toEqual(['7'])
    expect(queueEvents.find(events => events === injected)!.opts.lastEventId).toBe(undefined)
    await app.close()
    expect(queueEvents.map(({ closes }) => closes)).toEqual([1, 1])
  })

  it('inject into a component, its worker lazily', async () => {
    @Injectable([IQueue(Emails), $i.provide(IWorker(Emails))])
    @Profile('builder-inject')
    class Signup {
      constructor(
        readonly emails: IQueue<typeof Emails>,
        readonly worker: { get(): unknown },
      ) {}
    }
    const { app, queues, workers } = await boot(
      b =>
        b
          .connection(connection)
          .queue(Emails)
          .worker(Emails, { welcome: () => {} }),
      { profiles: ['builder-inject'] },
    )

    const signup = app.container.get(Signup)

    expect(signup.emails).toBe(queues[0])
    expect(workers).toEqual([])
    expect(signup.worker.get()).toBe(workers[0])
    await app.close()
  })

  it('refuse the worker of a queue nothing processes', async () => {
    const { app } = await boot(b => b.connection(connection).queue(Emails))

    expect(() => app.container.get(IWorker(Emails))).toThrow(ErrBullMQConfiguration)
    await app.close()
  })
})

describe('logger', () => {
  it('is the application logger under the name of the feature, the given one as it is, or none', async () => {
    const failure = new Error('connection lost')
    const application = new RecordingLogger()
    const own = new RecordingLogger()

    for (const logger of [undefined, own, false] as const) {
      const { app, queues } = await boot(
        b => {
          b.connection(connection).queue(Emails)
          if (logger !== undefined) {
            b.logger(logger)
          }
        },
        { logger: application },
      )
      app.container.get(IQueue(Emails))
      queues[0]!.emit('error', failure)
      await app.close()
    }

    expect(application.at('error').map(({ bindings }) => bindings.name)).toEqual(['bullmq'])
    expect(own.at('error').map(({ bindings }) => bindings)).toEqual([{}])
  })
})
