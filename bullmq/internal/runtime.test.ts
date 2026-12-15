import { Second } from '@caffeinejs/std/duration'
import type { Telemetry } from 'bullmq'
import { describe, expect, it } from 'vitest'

import { deferred, type FakeBullMQ, fakeBullMQ, FakeQueueEvents } from '../bullmq.testkit.js'
import type { BullMQClasses, QueueSettings, WorkerSettings } from '../config.js'
import { job, queue, type QueueRef } from '../contract.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { RecordingLogger } from '../log.testkit.js'
import type { QueueEventsPlan, WorkerPlan } from './plan.js'
import { BullMQRuntime, type RuntimeOptions } from './runtime.js'

const Emails = queue('emails', { welcome: job() })
const Media = queue('media', { resize: job() })

const connection = { host: 'redis.example.com' }
const telemetry = {} as Telemetry

interface Given extends Partial<RuntimeOptions> {
  bull?: FakeBullMQ
}

function setup({ bull = fakeBullMQ(), ...given }: Given = {}) {
  const log = new RecordingLogger()
  const runtime = new BullMQRuntime({
    name: 'default',
    connection,
    flags: {},
    classes: bull.classes,
    defaultJobOptions: {},
    defaultWorkerOptions: {},
    queues: new Map([[Emails, {}]]),
    workers: new Map(),
    queueEvents: new Map(),
    around: [],
    notRetryable: [],
    startWorkers: true,
    drainTimeout: 20 * Second,
    log,
    ...given,
  })

  return { runtime, log, ...bull }
}

function worker(ref: QueueRef, settings: WorkerSettings = {}): [QueueRef, WorkerPlan] {
  const handlers = new Map(Object.keys(ref.jobs).map(name => [name, async () => undefined]))
  return [ref, { queue: ref, owner: 'test', settings, notRetryable: [], work: { kind: 'functions', handlers } }]
}

function listener(ref: QueueRef, onCompleted: () => unknown = () => undefined): [QueueRef, QueueEventsPlan[]] {
  const target = { provider: { get: () => ({ onCompleted }) } }
  return [ref, [{ queue: ref, target, events: new Map([['onCompleted', 'completed']]) }]]
}

describe('what each BullMQ object is constructed with', () => {
  it('is the connection alone when nothing else is set, so every BullMQ default holds', async () => {
    const { runtime, queues, workers, queueEvents, flowProducers } = setup({
      workers: new Map([worker(Emails)]),
      queueEvents: new Map([listener(Emails)]),
    })

    runtime.createQueue(Emails)
    runtime.createFlowProducer()
    await runtime.start()

    expect(queues.map(({ name, opts }) => [name, opts])).toEqual([['emails', { connection, defaultJobOptions: {} }]])
    expect(workers.map(({ name, opts }) => [name, opts])).toEqual([
      ['emails', { connection, settings: {}, autorun: false }],
    ])
    expect(queueEvents.map(({ name, opts }) => [name, opts])).toEqual([['emails', { connection, autorun: false }]])
    expect(flowProducers.map(({ opts }) => opts)).toEqual([{ connection }])
    for (const { opts } of [...queues, ...workers, ...queueEvents, ...flowProducers]) {
      expect(Object.values(opts)).not.toContain(undefined)
      expect(opts.connection).toBe(connection)
    }
  })

  it('carries the prefix, the telemetry and the connection flags to every object that takes them', async () => {
    const { runtime, queues, workers, queueEvents, flowProducers } = setup({
      prefix: 'staging',
      telemetry,
      flags: { skipVersionCheck: true },
      workers: new Map([worker(Emails)]),
      queueEvents: new Map([listener(Emails)]),
    })

    runtime.createQueue(Emails)
    runtime.createFlowProducer()
    await runtime.start()

    for (const { opts } of [...queues, ...workers, ...flowProducers]) {
      expect(opts).toMatchObject({ prefix: 'staging', telemetry, skipVersionCheck: true })
    }
    expect(queueEvents[0]!.opts).toEqual({ connection, prefix: 'staging', skipVersionCheck: true, autorun: false })
  })

  it('lets a queue, its events and its worker set their own connection flags', async () => {
    const own = { skipVersionCheck: false }
    const { runtime, queues, workers, queueEvents } = setup({
      flags: { skipVersionCheck: true, skipWaitingForReady: true },
      queues: new Map([[Emails, { ...own, queueEvents: own }]]),
      workers: new Map([worker(Emails, own)]),
      queueEvents: new Map([listener(Emails)]),
    })

    runtime.createQueue(Emails)
    await runtime.start()

    for (const { opts } of [...queues, ...workers, ...queueEvents]) {
      expect(opts).toMatchObject({ skipVersionCheck: false, skipWaitingForReady: true })
    }
  })

  it('merges the job options key by key, the queue over the instance, and ignores undefined', () => {
    const settings: QueueSettings = {
      streams: { events: { maxLen: 10 } },
      defaultJobOptions: { attempts: 5, delay: undefined },
      queueEvents: { lastEventId: '0' },
    }
    const { runtime, queues } = setup({
      defaultJobOptions: { attempts: 3, delay: 100, removeOnComplete: true },
      queues: new Map([[Emails, settings]]),
    })

    runtime.createQueue(Emails)

    expect(queues[0]!.opts).toEqual({
      connection,
      streams: { events: { maxLen: 10 } },
      defaultJobOptions: { attempts: 5, delay: 100, removeOnComplete: true },
    })
  })

  it('merges the worker options key by key, the processor over the instance, and ignores undefined', () => {
    const { runtime, workers } = setup({
      defaultWorkerOptions: { concurrency: 2, lockDuration: 60_000, maxStalledCount: 3 },
      workers: new Map([worker(Emails, { concurrency: 10, lockDuration: undefined })]),
    })

    runtime.worker(Emails)

    expect(workers[0]!.opts).toEqual({
      connection,
      concurrency: 10,
      lockDuration: 60_000,
      maxStalledCount: 3,
      settings: {},
      autorun: false,
    })
  })

  it('hands a worker the repeat strategy of its queue, which schedules every run but the first', () => {
    const repeatStrategy = async () => 1
    const instance = async () => 2
    const backoffStrategy = () => 3
    const { runtime, workers } = setup({
      defaultWorkerOptions: { settings: { repeatStrategy: instance, backoffStrategy } },
      queues: new Map<QueueRef, QueueSettings>([
        [Emails, { settings: { repeatStrategy } }],
        [Media, { settings: { repeatStrategy } }],
      ]),
      workers: new Map([worker(Emails), worker(Media, { settings: { repeatStrategy: instance } })]),
    })

    runtime.worker(Emails)
    runtime.worker(Media)

    expect(workers[0]!.opts.settings).toEqual({ repeatStrategy, backoffStrategy })
    expect(workers[1]!.opts.settings).toEqual({ repeatStrategy: instance, backoffStrategy })
  })
})

describe('objects', () => {
  it('include one worker per queue, created on first use and kept, so a queue is never processed twice', () => {
    const { runtime, workers } = setup({ workers: new Map([worker(Emails)]) })
    expect(workers).toEqual([])

    expect(runtime.worker(Emails)).toBe(runtime.worker(Emails))
    expect(workers).toHaveLength(1)
  })

  it('are a new queue and a new flow producer on every call: the container is what keeps them', () => {
    const { runtime } = setup()

    expect(runtime.createQueue(Emails)).not.toBe(runtime.createQueue(Emails))
    expect(runtime.createFlowProducer()).not.toBe(runtime.createFlowProducer())
  })

  it('log the errors they report, which would end the process with no listener', () => {
    const { runtime, queues, flowProducers, log } = setup()
    const failure = new Error('connection lost')
    runtime.createQueue(Emails)
    runtime.createFlowProducer()

    queues[0]!.emit('error', failure)
    flowProducers[0]!.emit('error', failure)

    const errors = log.at('error')
    expect(errors).toHaveLength(2)
    expect(errors[0]!.fields.err).toBe(failure)
    expect(errors[1]!.fields.err).toBe(failure)
  })

  it('refuse a worker nobody declared', () => {
    const { runtime } = setup()

    expect(() => runtime.worker(Emails)).toThrow(ErrBullMQConfiguration)
  })
})

describe('start and stop', () => {
  it('runs every worker but one that opts out of running by itself', async () => {
    const { runtime, workers } = setup({
      queues: new Map<QueueRef, QueueSettings>([
        [Emails, {}],
        [Media, {}],
      ]),
      workers: new Map([worker(Emails), worker(Media, { autorun: false })]),
    })

    await runtime.start()

    expect(workers.map(({ name, isRunning }, index) => [name, isRunning.call(workers[index])])).toEqual([
      ['emails', true],
    ])
    expect(runtime.startedWorkers()).toEqual(workers)
  })

  it('lets a processor run in spite of the instance default', async () => {
    const { runtime, workers } = setup({
      defaultWorkerOptions: { autorun: false },
      workers: new Map([worker(Emails, { autorun: true })]),
    })

    await runtime.start()

    expect(workers.map(fake => fake.isRunning())).toEqual([true])
  })

  it('listens to queue events in a process that starts no worker', async () => {
    const { runtime, workers, queueEvents } = setup({
      startWorkers: false,
      workers: new Map([worker(Emails)]),
      queueEvents: new Map([listener(Emails)]),
    })

    await runtime.start()

    expect(workers).toEqual([])
    expect(queueEvents.map(fake => fake.isRunning())).toEqual([true])
    expect(runtime.startedWorkers()).toEqual([])
  })

  it('closes what it created when a later one cannot be, and throws the same error', async () => {
    const bull = fakeBullMQ()
    const failure = new Error('bad option')
    const { Worker } = bull.classes
    const classes = {
      ...bull.classes,
      Worker: function (name: string, processor: never, opts: never) {
        if (name === 'media') {
          throw failure
        }
        return new Worker(name, processor, opts)
      } as unknown as typeof Worker,
    }
    const { runtime, workers } = setup({
      bull,
      classes,
      queues: new Map<QueueRef, QueueSettings>([
        [Emails, {}],
        [Media, {}],
      ]),
      workers: new Map([worker(Emails), worker(Media)]),
    })

    await expect(runtime.start()).rejects.toBe(failure)
    expect(workers.map(({ name, closed }) => [name, closed])).toEqual([['emails', true]])
  })

  it('stops every worker and listener once, the event methods included, and leaves the queues open', async () => {
    const gate = deferred()
    const { runtime, queues, workers, queueEvents } = setup({
      workers: new Map([worker(Emails)]),
      queueEvents: new Map([listener(Emails, () => gate.promise)]),
    })
    runtime.createQueue(Emails)
    await runtime.start()
    queueEvents[0]!.emit('completed')
    let stopped = false

    const stopping = runtime.stop().then(() => (stopped = true))
    await new Promise(setImmediate)
    expect([workers[0]!.closed, queueEvents[0]!.closed, stopped]).toEqual([true, true, false])

    gate.resolve()
    await stopping
    await runtime.stop()
    expect([workers[0]!.closes, queueEvents[0]!.closes, queues[0]!.closes]).toEqual([1, 1, 0])
  })

  it('closes a worker that was only run by hand', async () => {
    const { runtime, workers } = setup({ startWorkers: false, workers: new Map([worker(Emails)]) })
    void runtime.worker(Emails).run()
    await runtime.start()
    expect(workers[0]!.isRunning()).toBe(true)

    await runtime.stop()

    expect(workers[0]!.closed).toBe(true)
  })

  it('logs queue events that stop by themselves, which nothing awaits', async () => {
    const failure = new Error('connection lost')
    class Stopping extends FakeQueueEvents {
      override run(): Promise<void> {
        return Promise.reject(failure)
      }
    }
    const classes = { ...fakeBullMQ().classes, QueueEvents: Stopping as unknown as BullMQClasses['QueueEvents'] }
    const { runtime, log } = setup({ classes, queueEvents: new Map([listener(Emails)]) })

    await runtime.start()
    await new Promise(setImmediate)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })

  it('logs queue events that cannot close, and still waits for their running methods', async () => {
    const failure = new Error('connection lost')
    const gate = deferred()
    const { runtime, workers, queueEvents, log } = setup({
      workers: new Map([worker(Emails)]),
      queueEvents: new Map([listener(Emails, () => gate.promise)]),
    })
    await runtime.start()
    queueEvents[0]!.close = () => Promise.reject(failure)
    queueEvents[0]!.emit('completed')
    let stopped = false

    const stopping = runtime.stop().then(() => (stopped = true))
    await new Promise(setImmediate)
    expect([workers[0]!.closed, stopped]).toEqual([true, false])

    gate.resolve()
    await stopping
    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })

  it('gives up on queue events that do not close in time', async () => {
    const { runtime, log } = setup({
      bull: fakeBullMQ({ closeGate: new Promise(() => undefined) }),
      drainTimeout: 1,
      queueEvents: new Map([listener(Emails)]),
    })
    await runtime.start()

    await runtime.stop()

    expect(log.at('warn')).toHaveLength(1)
  })
})

describe('registers', () => {
  it('tells its own queues from the others', () => {
    const { runtime } = setup()

    expect([runtime.registers(Emails), runtime.registers(Media)]).toEqual([true, false])
  })
})
