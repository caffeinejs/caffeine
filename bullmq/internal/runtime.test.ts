import { Second } from '@caffeinejs/std/duration'
import type { Telemetry } from 'bullmq'
import type { Redis } from 'ioredis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  deferred,
  type FakeBullMQ,
  fakeBullMQ,
  FakeQueueEvents,
  instanceSettings,
  noLookup,
} from '../bullmq.testkit.js'
import type { BullMQClasses, QueueSettings, WorkerSettings } from '../config.js'
import { job, queue, type QueueRef } from '../contract.js'
import { OnQueueEvent, QueueEventsHandler, type QueueEventsHandlerOptions } from '../decorators/index.js'
import { ErrBullMQConfiguration } from '../errors.js'
import type { BullMQJobScope } from '../job_scope.js'
import { RecordingLogger } from '../log.testkit.js'
import type { ClassSource } from './instance.js'
import { InstancePlan, type InstanceSettings, type WorkerRegistration } from './plan.js'
import { BullMQRuntime } from './runtime.js'

const Emails = queue('emails', { welcome: job() })
const Media = queue('media', { resize: job() })

const connection = { host: 'redis.example.com' }

interface Given extends Partial<InstanceSettings> {
  bull?: FakeBullMQ
  listeners?: ClassSource[]
  scope?: Pick<BullMQJobScope, 'run'>
  telemetry?: Telemetry
}

function setup({
  bull = fakeBullMQ(),
  listeners = [],
  scope = { run: (_job, _log, work) => work() },
  telemetry,
  ...given
}: Given = {}) {
  const log = new RecordingLogger()
  const settings = instanceSettings({ classes: bull.classes, queues: new Map([[Emails, {}]]), ...given })
  const plan = new InstancePlan(settings, connection, telemetry, [], listeners, noLookup)
  const runtime = new BullMQRuntime(settings, plan, log, scope)

  return { runtime, plan, log, ...bull }
}

function worker(ref: QueueRef, settings: WorkerSettings = {}): WorkerRegistration {
  const handlers = new Map(Object.keys(ref.jobs).map(name => [name, async () => undefined]))
  return { queue: ref, work: { kind: 'functions', handlers }, settings }
}

function listener(
  ref: QueueRef,
  onCompleted: () => unknown = () => undefined,
  options?: QueueEventsHandlerOptions,
): ClassSource {
  @QueueEventsHandler(ref, options)
  class Handler {
    @OnQueueEvent('completed')
    onCompleted(): void {}
  }

  return { type: Handler, provider: { get: () => ({ onCompleted }) } }
}

describe('objects', () => {
  it('constructs each object with the options of its plan', async () => {
    const { runtime, plan, queues, workers, queueEvents, flowProducers, queueEventsProducers } = setup({
      queues: new Map([[Emails, { queueEvents: { lastEventId: '0' } }]]),
      registrations: [worker(Emails)],
      listeners: [listener(Emails)],
    })

    runtime.createQueue(Emails)
    runtime.createFlowProducer()
    runtime.createQueueEventsProducer(Emails)
    await runtime.start()

    expect(queues.map(({ name, opts }) => [name, opts])).toEqual([['emails', plan.queueOptions(Emails)]])
    expect(workers.map(({ name, opts }) => [name, opts])).toEqual([['emails', plan.workerOptions(Emails)]])
    expect(queueEvents.map(({ name, opts }) => [name, opts])).toEqual([['emails', plan.eventsOptions(Emails)]])
    expect(queueEvents[0]!.opts.lastEventId).toBe('0')
    expect(flowProducers.map(({ opts }) => opts)).toEqual([plan.flowProducerOptions()])
    expect(queueEventsProducers.map(({ name, opts }) => [name, opts])).toEqual([
      ['emails', plan.producerOptions(Emails)],
    ])
  })

  it('include one worker per queue, created on first use and kept, so a queue is never processed twice', () => {
    const { runtime, workers } = setup({ registrations: [worker(Emails)] })
    expect(workers).toEqual([])

    expect(runtime.worker(Emails)).toBe(runtime.worker(Emails))
    expect(workers).toHaveLength(1)
  })

  it('are a new queue, queue events object, queue events producer and flow producer on every call: the container is what keeps them', () => {
    const { runtime } = setup()

    expect(runtime.createQueue(Emails)).not.toBe(runtime.createQueue(Emails))
    expect(runtime.createQueueEvents(Emails)).not.toBe(runtime.createQueueEvents(Emails))
    expect(runtime.createQueueEventsProducer(Emails)).not.toBe(runtime.createQueueEventsProducer(Emails))
    expect(runtime.createFlowProducer()).not.toBe(runtime.createFlowProducer())
  })

  it('records every queue and flow producer it creates, for the readiness check', () => {
    const { runtime, queues, flowProducers } = setup()
    expect(runtime.queues()).toEqual([])
    expect(runtime.flowProducers()).toEqual([])

    runtime.createQueue(Emails)
    runtime.createQueue(Emails)
    runtime.createFlowProducer()

    expect(runtime.queues()).toHaveLength(2)
    expect(queues.every(queue => runtime.queues().includes(queue as never))).toBe(true)
    expect(runtime.flowProducers()).toHaveLength(1)
    expect(runtime.flowProducers()[0]).toBe(flowProducers[0])
  })

  it("builds a queue events producer without the instance's telemetry, which BullMQ's producer does not take", () => {
    const { runtime, queueEventsProducers } = setup({ telemetry: {} as Telemetry })

    runtime.createQueueEventsProducer(Emails)

    expect(queueEventsProducers[0]!.opts).toEqual({ connection })
  })

  it('records every queue events producer it creates, for the readiness check', () => {
    const { runtime, queueEventsProducers } = setup()
    expect(runtime.queueEventsProducers()).toEqual([])

    runtime.createQueueEventsProducer(Emails)
    runtime.createQueueEventsProducer(Emails)

    const recorded = runtime.queueEventsProducers()
    expect(recorded).toHaveLength(2)
    expect(recorded[0]).toBe(queueEventsProducers[0])
    expect(recorded[1]).toBe(queueEventsProducers[1])
  })

  it("build queue events for user code with the queue's options, running at once", () => {
    const { runtime, plan, queueEvents } = setup({
      queues: new Map([[Emails, { queueEvents: { lastEventId: '0' } }]]),
    })

    expect(runtime.createQueueEvents(Emails)).toBe(queueEvents[0])
    expect(queueEvents[0]!.opts).toEqual(plan.eventsOptions(Emails))
    expect(queueEvents[0]!.opts.lastEventId).toBe('0')
    expect(queueEvents[0]!.isRunning()).toBe(true)
  })

  it('log the errors they report, which would end the process with no listener', () => {
    const { runtime, queues, queueEvents, flowProducers, log } = setup()
    const failure = new Error('connection lost')
    runtime.createQueue(Emails)
    runtime.createQueueEvents(Emails)
    runtime.createFlowProducer()

    queues[0]!.emit('error', failure)
    queueEvents[0]!.emit('error', failure)
    flowProducers[0]!.emit('error', failure)

    const errors = log.at('error')
    expect(errors).toHaveLength(3)
    expect(errors[0]!.fields.err).toBe(failure)
    expect(errors[1]!.fields.err).toBe(failure)
    expect(errors[2]!.fields.err).toBe(failure)
  })

  it('logs the errors a queue events producer reports', () => {
    const { runtime, queueEventsProducers, log } = setup()
    const failure = new Error('connection lost')
    runtime.createQueueEventsProducer(Emails)

    queueEventsProducers[0]!.emit('error', failure)

    const errors = log.at('error')
    expect(errors).toHaveLength(1)
    expect(errors[0]!.fields.err).toBe(failure)
  })

  it('log queue events for user code that stop by themselves', async () => {
    const failure = new Error('connection lost')
    class Stopping extends FakeQueueEvents {
      override run(): Promise<void> {
        return Promise.reject(failure)
      }
    }
    const classes = { ...fakeBullMQ().classes, QueueEvents: Stopping as unknown as BullMQClasses['QueueEvents'] }
    const { runtime, log } = setup({ classes })

    runtime.createQueueEvents(Emails)
    await new Promise(setImmediate)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })

  it('refuse a worker nobody declared', () => {
    const { runtime } = setup()

    expect(() => runtime.worker(Emails)).toThrow(ErrBullMQConfiguration)
  })
})

describe('createFlowProducer', () => {
  const given = {
    defaultJobOptions: { removeOnComplete: true },
    queues: new Map<QueueRef, QueueSettings>([
      [Emails, { defaultJobOptions: { attempts: 3 } }],
      [Media, {}],
    ]),
  }
  const emailsLeaf = { name: 'welcome', queueName: 'emails', data: {} }
  const mediaLeaf = { name: 'resize', queueName: 'media', data: {} }

  it('gives each node of a registered queue its options, so a flow job retries as one from queue.add does', async () => {
    const { runtime, flowProducers } = setup(given)
    const flow = {
      ...emailsLeaf,
      opts: { priority: 1 },
      children: [mediaLeaf, { ...emailsLeaf, opts: { attempts: 1 } }, { name: 'x', queueName: 'other', data: {} }],
    }
    const before = structuredClone(flow)

    await runtime.createFlowProducer().add(flow)

    expect(flowProducers[0]!.calls[0]!.flows).toStrictEqual([
      {
        ...emailsLeaf,
        opts: { removeOnComplete: true, attempts: 3, priority: 1 },
        children: [
          { ...mediaLeaf, opts: { removeOnComplete: true } },
          { ...emailsLeaf, opts: { removeOnComplete: true, attempts: 1 } },
          { name: 'x', queueName: 'other', data: {} },
        ],
      },
    ])
    expect(flow).toStrictEqual(before)
  })

  it("lets the queuesOptions given to add win over the queue's, and a node's opts over both", async () => {
    const { runtime, flowProducers } = setup(given)
    const opts = { queuesOptions: { emails: { defaultJobOptions: { attempts: 5 } } } }

    await runtime
      .createFlowProducer()
      .add({ ...emailsLeaf, children: [{ ...emailsLeaf, opts: { attempts: 1 } }] }, opts)

    const [call] = flowProducers[0]!.calls
    expect(call!.flows).toStrictEqual([
      {
        ...emailsLeaf,
        opts: { removeOnComplete: true, attempts: 5 },
        children: [{ ...emailsLeaf, opts: { removeOnComplete: true, attempts: 1 } }],
      },
    ])
    expect(call!.opts).toStrictEqual(opts)
  })

  it('leaves the queuesOptions of a queue it does not register to BullMQ, which applies them itself', async () => {
    const { runtime, flowProducers } = setup(given)
    const other = { name: 'x', queueName: 'other', data: {} }
    const opts = { queuesOptions: { other: { defaultJobOptions: { attempts: 2 } } } }

    await runtime.createFlowProducer().add(other, opts)

    const [call] = flowProducers[0]!.calls
    expect(call!.flows).toStrictEqual([other])
    expect(call!.opts).toStrictEqual(opts)
  })

  it('gives the options in addBulk too, children included, where BullMQ takes no queuesOptions', async () => {
    const { runtime, flowProducers } = setup(given)

    await runtime.createFlowProducer().addBulk([{ ...emailsLeaf, children: [mediaLeaf] }, mediaLeaf])

    expect(flowProducers[0]!.calls[0]!.flows).toStrictEqual([
      {
        ...emailsLeaf,
        opts: { removeOnComplete: true, attempts: 3 },
        children: [{ ...mediaLeaf, opts: { removeOnComplete: true } }],
      },
      { ...mediaLeaf, opts: { removeOnComplete: true } },
    ])
  })

  // BullMQ passes a trace's context to a flow job only when its node has `opts`.
  it('leaves a node without opts as it is when its queue has no job options, so its tracing does not change', async () => {
    const { runtime, flowProducers } = setup({ queues: new Map([[Emails, {}]]) })
    const producer = runtime.createFlowProducer()

    await producer.add(emailsLeaf)
    await producer.addBulk([emailsLeaf])

    expect(flowProducers[0]!.calls.map(({ flows }) => flows)).toStrictEqual([[emailsLeaf], [emailsLeaf]])
  })
})

describe('start and stop', () => {
  it('runs every worker but one that opts out of running by itself', async () => {
    const { runtime, workers } = setup({
      queues: new Map<QueueRef, QueueSettings>([
        [Emails, {}],
        [Media, {}],
      ]),
      registrations: [worker(Emails), worker(Media, { autorun: false })],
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
      registrations: [worker(Emails, { autorun: true })],
    })

    await runtime.start()

    expect(workers.map(fake => fake.isRunning())).toEqual([true])
  })

  it('listens to queue events in a process that starts no worker', async () => {
    const { runtime, workers, queueEvents } = setup({
      startWorkers: false,
      registrations: [worker(Emails)],
      listeners: [listener(Emails)],
    })

    await runtime.start()

    expect(workers).toEqual([])
    expect(queueEvents.map(fake => fake.isRunning())).toEqual([true])
    expect(runtime.startedWorkers()).toEqual([])
  })

  it('gives each handler class a queue events object of its own, with its own options, and only its methods', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const { runtime, queueEvents } = setup({
      queues: new Map([[Emails, { queueEvents: { lastEventId: '0' } }]]),
      listeners: [listener(Emails, first), listener(Emails, second, { queueEvents: { lastEventId: '7' } })],
    })

    await runtime.start()
    const byCursor = (id: string) => queueEvents.find(({ opts }) => opts.lastEventId === id)!

    expect(queueEvents).toHaveLength(2)
    expect([byCursor('0').isRunning(), byCursor('7').isRunning()]).toEqual([true, true])
    byCursor('0').emit('completed')
    await new Promise(setImmediate)
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 0])
    byCursor('7').emit('completed')
    await new Promise(setImmediate)
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1])

    await runtime.stop()
    expect(queueEvents.map(({ closed }) => closed)).toEqual([true, true])
  })

  it('opens no queue events for a queue nobody listens to, which would hold a connection for nothing', async () => {
    const { runtime, queueEvents } = setup({
      queues: new Map<QueueRef, QueueSettings>([
        [Emails, {}],
        [Media, {}],
      ]),
      listeners: [listener(Media)],
    })

    await runtime.start()

    expect(queueEvents.map(({ name }) => name)).toEqual(['media'])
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
      registrations: [worker(Emails), worker(Media)],
    })

    await expect(runtime.start()).rejects.toBe(failure)
    expect(workers.map(({ name, closed }) => [name, closed])).toEqual([['emails', true]])
  })

  it('stops every worker and listener once, the event methods included, and leaves the queues open', async () => {
    const gate = deferred()
    const { runtime, queues, workers, queueEvents } = setup({
      registrations: [worker(Emails)],
      listeners: [listener(Emails, () => gate.promise)],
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

  it('closes the listeners only once the workers have finished their jobs, whose events they still report', async () => {
    const gate = deferred()
    const { runtime, workers, queueEvents } = setup({
      registrations: [
        { ...worker(Emails), work: { kind: 'functions', handlers: new Map([['welcome', () => gate.promise]]) } },
      ],
      listeners: [listener(Emails)],
    })
    await runtime.start()
    const running = workers[0]!.deliver({ name: 'welcome' })

    const stopping = runtime.stop()
    await new Promise(setImmediate)
    expect(queueEvents[0]!.closed).toBe(false)

    gate.resolve()
    await running
    await stopping
    expect(queueEvents[0]!.closed).toBe(true)
  })

  it('gives the listeners only the time the workers left them', async () => {
    const gate = deferred()
    const { runtime, workers, queueEvents } = setup({
      registrations: [
        { ...worker(Emails), work: { kind: 'functions', handlers: new Map([['welcome', () => gate.promise]]) } },
      ],
      listeners: [listener(Emails, () => new Promise(() => undefined))],
    })
    await runtime.start()
    void workers[0]!.deliver({ name: 'welcome' })
    queueEvents[0]!.emit('completed')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    onTestFinished(() => void vi.useRealTimers())
    let stopped = false

    const stopping = runtime.stop(5 * Second).then(() => (stopped = true))
    await vi.advanceTimersByTimeAsync(2 * Second)
    gate.resolve()
    await vi.advanceTimersByTimeAsync(3 * Second - 1)
    expect(stopped).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(stopped).toBe(true)
    await stopping
  })

  it('closes a worker that was only run by hand', async () => {
    const { runtime, workers } = setup({ startWorkers: false, registrations: [worker(Emails)] })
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
    const { runtime, log } = setup({ classes, listeners: [listener(Emails)] })

    await runtime.start()
    await new Promise(setImmediate)

    expect(log.at('error')).toHaveLength(1)
    expect(log.at('error')[0]!.fields.err).toBe(failure)
  })

  it('logs queue events that cannot close, and still waits for their running methods', async () => {
    const failure = new Error('connection lost')
    const gate = deferred()
    const { runtime, workers, queueEvents, log } = setup({
      registrations: [worker(Emails)],
      listeners: [listener(Emails, () => gate.promise)],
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
      listeners: [listener(Emails)],
    })
    await runtime.start()

    await runtime.stop()

    expect(log.at('warn')).toHaveLength(1)
  })
})

describe('job scope', () => {
  it('runs each job inside the job scope, around the wrappers the builder was given', async () => {
    const order: string[] = []
    const scope: Pick<BullMQJobScope, 'run'> = {
      run: async (_job, _log, work) => {
        order.push('open')
        try {
          return await work()
        } finally {
          order.push('close')
        }
      },
    }
    const { runtime, workers } = setup({
      scope,
      around: [
        next => async (job, token, signal) => {
          order.push('around')
          return next(job, token, signal)
        },
      ],
      registrations: [
        {
          ...worker(Emails),
          work: {
            kind: 'functions',
            handlers: new Map([
              [
                'welcome',
                async () => {
                  order.push('handler')
                },
              ],
            ]),
          },
        },
      ],
    })
    await runtime.start()

    await workers[0]!.deliver({ name: 'welcome' })

    expect(order).toEqual(['open', 'around', 'handler', 'close'])
  })
})

describe('a worker connection that disables the offline queue', () => {
  const offline = { host: 'worker.example.com', enableOfflineQueue: false }
  const client = { options: { enableOfflineQueue: false } } as unknown as Redis

  it.each([
    ['options', offline],
    ['a client', client],
  ])('is reported once for a worker given %s, naming its queue and owner', async (_case, given) => {
    const { runtime, log } = setup({ registrations: [worker(Emails, { connection: given })] })

    await runtime.start()

    const warnings = log.at('warn')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.fields).toMatchObject({ queue: 'emails', processor: 'b.worker(...)' })
  })

  it('is not reported when only the queue has it and the worker names another connection', async () => {
    const { runtime, log } = setup({
      queues: new Map<QueueRef, QueueSettings>([
        [Emails, { connection: offline, worker: { connection: { host: 'worker.example.com' } } }],
      ]),
      registrations: [worker(Emails)],
    })

    await runtime.start()

    expect(log.at('warn')).toEqual([])
  })

  it('is reported for a worker that inherits it from its queue', async () => {
    const { runtime, log } = setup({
      queues: new Map<QueueRef, QueueSettings>([[Emails, { connection: offline }]]),
      registrations: [worker(Emails)],
    })

    await runtime.start()

    expect(log.at('warn')).toHaveLength(1)
  })

  it('is not reported when workers are off and nothing injects the worker', async () => {
    const { runtime, log } = setup({
      startWorkers: false,
      registrations: [worker(Emails, { connection: offline })],
    })

    await runtime.start()

    expect(log.at('warn')).toEqual([])
  })
})

describe('registers', () => {
  it('tells its own queues from the others', () => {
    const { runtime } = setup()

    expect([runtime.registers(Emails), runtime.registers(Media)]).toEqual([true, false])
  })
})
