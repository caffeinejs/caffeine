import { token } from '@caffeinejs/di'
import type { Telemetry } from 'bullmq'
import type { Redis } from 'ioredis'
import { describe, expect, it } from 'vitest'

import { instanceSettings, noLookup } from '../bullmq.testkit.js'
import type { JobProcessor, QueueSettings } from '../config.js'
import { event, job, queue, type JobOf, type QueueRef } from '../contract.js'
import {
  JobHandler,
  OnJobError,
  OnQueueEvent,
  OnWorkerEvent,
  QueueEventsHandler,
  QueueProcessor,
} from '../decorators/index.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { type ConnectionLookup, InstancePlan, type InstanceSettings, type WorkerRegistration } from './plan.js'

const connection = { host: 'redis.example.com' }

interface Given extends Partial<InstanceSettings> {
  processors?: Function[]
  listeners?: Function[]
  telemetry?: Telemetry
  lookup?: ConnectionLookup
}

// The classes stand for what the container would hand over: the plan reads their decorators, never builds them.
function planOf({
  processors = [],
  listeners = [],
  telemetry,
  lookup = noLookup,
  ...settings
}: Given = {}): InstancePlan {
  const sources = (types: Function[]) => types.map(type => ({ type, provider: { get: () => ({}) } }))

  return new InstancePlan(
    instanceSettings(settings),
    connection,
    telemetry,
    sources(processors),
    sources(listeners),
    lookup,
  )
}

function queuesOf(...refs: QueueRef[]): Map<QueueRef, QueueSettings> {
  return new Map(refs.map(ref => [ref, {}]))
}

function thrownBy(call: () => unknown): unknown {
  try {
    call()
  } catch (error) {
    return error
  }

  return undefined
}

function emails() {
  return queue('emails', { welcome: job<{ userID: string }>(), digest: job<{ day: string }, number>() })
}

const noop: JobProcessor = async () => undefined

describe('the worker of each queue', () => {
  it('maps each job, error and event to the method that takes it', () => {
    const Emails = emails()
    class ErrBounced extends Error {}
    class ErrThrottled extends Error {}

    @QueueProcessor(Emails, { worker: { concurrency: 5 }, notRetryable: [ErrBounced] })
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      sendWelcome(): void {}

      @JobHandler(Emails.jobs.digest)
      sendDigest(): number {
        return 1
      }

      @OnJobError(ErrThrottled, RangeError)
      later(): void {}

      @OnWorkerEvent('failed')
      onFailed(): void {}

      @OnWorkerEvent('completed')
      onCompleted(): void {}
    }

    const worker = planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] }).queues.get(Emails)!.worker!

    expect(worker).toMatchObject({ queue: Emails, owner: 'EmailProcessor', settings: { concurrency: 5 } })
    expect(worker.notRetryable).toEqual([ErrBounced])
    expect(worker.work).toMatchObject({
      kind: 'class',
      handlers: new Map([
        ['welcome', 'sendWelcome'],
        ['digest', 'sendDigest'],
      ]),
      errors: new Map([
        [ErrThrottled, 'later'],
        [RangeError, 'later'],
      ]),
      events: new Map([
        ['onFailed', 'failed'],
        ['onCompleted', 'completed'],
      ]),
    })
  })

  it('leaves a class of a queue this instance does not register to another instance', () => {
    const Emails = emails()
    const Media = queue('media', { resize: job() })

    @QueueProcessor(Media)
    class MediaProcessor {
      @JobHandler(Media.jobs.resize)
      resize(): void {}
    }

    const own = planOf({ queues: queuesOf(Emails), processors: [MediaProcessor] })
    expect(own.queues.get(Emails)!.worker).toBeUndefined()
    expect(own.queues.has(Media)).toBe(false)
    expect(
      planOf({ queues: queuesOf(Emails, Media), processors: [MediaProcessor] }).queues.get(Media)!.worker!.owner,
    ).toBe('MediaProcessor')
  })

  it('takes the handlers a processor inherits, the nearest declaration of a method first', () => {
    const Emails = emails()

    class Base {
      @JobHandler(Emails.jobs.welcome)
      welcome(_job: JobOf<typeof Emails.jobs.welcome>): void {}

      @JobHandler(Emails.jobs.digest)
      digest(_job: JobOf<typeof Emails.jobs.digest>): number {
        return 1
      }
    }

    @QueueProcessor(Emails)
    class EmailProcessor extends Base {
      @JobHandler(Emails.jobs.digest)
      override digest(_job: JobOf<typeof Emails.jobs.digest>): number {
        return 2
      }
    }

    expect(
      planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] }).queues.get(Emails)!.worker!.work,
    ).toMatchObject({
      handlers: new Map([
        ['digest', 'digest'],
        ['welcome', 'welcome'],
      ]),
    })
  })

  it('writes the worker options from the application configuration', () => {
    const Emails = queue('emails', { welcome: job() })
    const config = { emails: { concurrency: 7 } }
    let seen: unknown

    @QueueProcessor(Emails, (options, kit) => {
      seen = kit.config
      options.worker = { concurrency: (kit.config as typeof config).emails.concurrency }
    })
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    const plan = planOf({ queues: queuesOf(Emails), processors: [EmailProcessor], config })

    expect(plan.workerOptions(Emails)).toEqual({ connection, concurrency: 7, settings: {}, autorun: false })
    expect(seen).toBe(config)
  })

  it('runs a worker function only for the instance that registers its queue, so once per application', () => {
    const Emails = queue('emails', { welcome: job() })
    const Media = queue('media', { resize: job() })
    let runs = 0

    @QueueProcessor(Emails, () => void runs++)
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    planOf({ queues: queuesOf(Media), processors: [EmailProcessor] })
    expect(runs).toBe(0)

    planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] })
    expect(runs).toBe(1)
  })

  it('keeps what a worker function threw as the cause', () => {
    const Emails = queue('emails', { welcome: job() })
    const failure = new TypeError('no such key')

    @QueueProcessor(Emails, () => {
      throw failure
    })
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    const error = thrownBy(() => planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] }))

    expect(error).toBeInstanceOf(ErrBullMQConfiguration)
    expect((error as Error).cause).toBe(failure)
  })

  it('takes the errors that are not retried from the function too', () => {
    const Emails = queue('emails', { welcome: job() })
    class ErrBounced extends Error {}

    @QueueProcessor(Emails, options => {
      options.notRetryable = [ErrBounced]
    })
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    expect(
      planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] }).queues.get(Emails)!.worker!.notRetryable,
    ).toEqual([ErrBounced])
  })

  it('refuses a second processor of a queue, which would take the jobs of the first', () => {
    const Emails = queue('emails', { welcome: job() })
    const work = { kind: 'functions' as const, handlers: new Map([['welcome', noop]]) }
    const registration = { queue: Emails, work, settings: {} }

    @QueueProcessor(Emails)
    class First {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    expect(() => planOf({ queues: queuesOf(Emails), processors: [First], registrations: [registration] })).toThrow(
      ErrBullMQConfiguration,
    )

    const Others = queue('others', { welcome: job() })
    const other = { ...registration, queue: Others }
    expect(planOf({ queues: queuesOf(Others), registrations: [other] }).queues.get(Others)!.worker!.owner).toBe(
      'b.worker(...)',
    )
    expect(() => planOf({ queues: queuesOf(Others), registrations: [other, other] })).toThrow(ErrBullMQConfiguration)
  })

  it('refuses a contract job nobody handles', () => {
    const Emails = emails()

    @QueueProcessor(Emails)
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    expect(() => planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] })).toThrow(ErrBullMQConfiguration)

    const Others = emails()
    const work = { kind: 'functions' as const, handlers: new Map([['welcome', noop]]) }
    expect(() => planOf({ queues: queuesOf(Others), registrations: [{ queue: Others, work, settings: {} }] })).toThrow(
      ErrBullMQConfiguration,
    )
  })

  it('refuses a handler of another contract, even one of the same name', () => {
    const Emails = queue('emails', { welcome: job() })
    const Copy = queue('emails', { welcome: job() })

    @QueueProcessor(Emails)
    class EmailProcessor {
      @JobHandler(Copy.jobs.welcome)
      welcome(): void {}
    }

    expect(() => planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] })).toThrow(ErrBullMQConfiguration)
  })

  it('refuses two handlers of one job', () => {
    const Emails = queue('emails', { welcome: job() })

    @QueueProcessor(Emails)
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}

      @JobHandler(Emails.jobs.welcome)
      again(): void {}
    }

    expect(() => planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] })).toThrow(ErrBullMQConfiguration)
  })

  it('refuses two error methods of one error class', () => {
    const Emails = queue('emails', { welcome: job() })

    @QueueProcessor(Emails)
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}

      @OnJobError(TypeError, RangeError)
      one(): void {}

      @OnJobError(RangeError)
      two(): void {}
    }

    expect(() => planOf({ queues: queuesOf(Emails), processors: [EmailProcessor] })).toThrow(ErrBullMQConfiguration)
  })
})

describe('the listeners of each queue', () => {
  it('plans every class of a registered queue, and only those', () => {
    const Emails = queue('emails', { welcome: job() })
    const Media = queue('media', { resize: job() })

    @QueueEventsHandler(Emails)
    class Audit {
      @OnQueueEvent('completed')
      onCompleted(): void {}
    }

    @QueueEventsHandler(Emails)
    class Metrics {
      @OnQueueEvent('failed')
      onFailed(): void {}
    }

    @QueueEventsHandler(Media)
    class Elsewhere {
      @OnQueueEvent('failed')
      onFailed(): void {}
    }

    const plan = planOf({ queues: queuesOf(Emails), listeners: [Audit, Metrics, Elsewhere] })

    expect([...plan.queues.keys()]).toEqual([Emails])
    expect(plan.queues.get(Emails)!.listeners.map(({ events }) => events)).toEqual([
      new Map([['onCompleted', 'completed']]),
      new Map([['onFailed', 'failed']]),
    ])
  })

  it('maps a method to the name of the contract event it listens to', () => {
    const Mail = queue('mail', { welcome: job() }, { events: { sent: event<{ to: string }>() } })

    @QueueEventsHandler(Mail)
    class MailEvents {
      @OnQueueEvent(Mail.events.sent)
      onSent(): void {}
    }

    const plan = planOf({ queues: queuesOf(Mail), listeners: [MailEvents] })

    expect(plan.queues.get(Mail)!.listeners[0]!.events).toEqual(new Map([['onSent', 'sent']]))
  })

  it('refuses an event of another contract, whose fields may differ under the same name', () => {
    const Mail = queue('mail', { welcome: job() }, { events: { sent: event<{ to: string }>() } })
    const Copy = queue('mail', { welcome: job() }, { events: { sent: event<{ to: string }>() } })

    @QueueEventsHandler(Mail)
    class CopyEvents {
      @OnQueueEvent(Copy.events.sent)
      sent(): void {}
    }

    const error = thrownBy(() => planOf({ queues: queuesOf(Mail), listeners: [CopyEvents] }))

    expect(error).toBeInstanceOf(ErrBullMQConfiguration)
    expect((error as ErrBullMQConfiguration).code).toBe('ERR_BULLMQ_CONFIGURATION')
  })

  it("gives each class its own options over the queue's, key by key", () => {
    const Emails = queue('emails', { welcome: job() })

    // A key the class leaves undefined, as a configuration function may, keeps the queue's value.
    @QueueEventsHandler(Emails, { queueEvents: { lastEventId: '42', blockingTimeout: undefined } })
    class Audit {}

    const plan = planOf({
      queues: new Map([[Emails, { queueEvents: { lastEventId: '0', blockingTimeout: 5000 } }]]),
      listeners: [Audit],
    })

    expect(plan.eventsOptions(Emails, plan.queues.get(Emails)!.listeners[0]!.settings)).toEqual({
      connection,
      lastEventId: '42',
      blockingTimeout: 5000,
      autorun: false,
    })
  })

  it("writes a class's queue events options from the application configuration", () => {
    const Emails = queue('emails', { welcome: job() })
    const config = { replay: '17' }
    let seen: unknown

    @QueueEventsHandler(Emails, (options, kit) => {
      seen = kit.config
      options.queueEvents = { lastEventId: (kit.config as typeof config).replay }
    })
    class Audit {}

    const plan = planOf({ queues: queuesOf(Emails), listeners: [Audit], config })

    expect(plan.queues.get(Emails)!.listeners[0]!.settings).toEqual({ lastEventId: '17' })
    expect(seen).toBe(config)
  })

  it("runs a class's queue events function only for the instance that registers its queue", () => {
    const Emails = queue('emails', { welcome: job() })
    const Media = queue('media', { resize: job() })
    let runs = 0

    @QueueEventsHandler(Emails, () => void runs++)
    class Audit {}

    planOf({ queues: queuesOf(Media), listeners: [Audit] })
    expect(runs).toBe(0)

    planOf({ queues: queuesOf(Emails), listeners: [Audit] })
    expect(runs).toBe(1)
  })

  it('keeps what a queue events function threw as the cause', () => {
    const Emails = queue('emails', { welcome: job() })
    const failure = new TypeError('no such key')

    @QueueEventsHandler(Emails, () => {
      throw failure
    })
    class Audit {}

    const error = thrownBy(() => planOf({ queues: queuesOf(Emails), listeners: [Audit] }))

    expect(error).toBeInstanceOf(ErrBullMQConfiguration)
    expect((error as Error).cause).toBe(failure)
  })
})

describe('what each BullMQ object is constructed with', () => {
  const Emails = queue('emails', { welcome: job() })
  const Media = queue('media', { resize: job() })
  const telemetry = {} as Telemetry

  // A worker declared with `b.worker(...)`, which every job of the queue needs a handler for.
  function declared(ref: QueueRef, settings: WorkerRegistration['settings'] = {}): WorkerRegistration {
    const handlers = new Map(Object.keys(ref.jobs).map(name => [name, noop]))
    return { queue: ref, work: { kind: 'functions', handlers }, settings }
  }

  it('is the connection alone when nothing else is set, so every BullMQ default holds', () => {
    const plan = planOf({ queues: queuesOf(Emails), registrations: [declared(Emails)] })

    const options = {
      queue: plan.queueOptions(Emails),
      worker: plan.workerOptions(Emails),
      events: plan.eventsOptions(Emails),
      flow: plan.flowProducerOptions(),
      producer: plan.producerOptions(Emails),
    }

    expect(options.queue).toEqual({ connection, defaultJobOptions: {} })
    expect(options.worker).toEqual({ connection, settings: {}, autorun: false })
    expect(options.events).toEqual({ connection, autorun: false })
    expect(options.flow).toEqual({ connection })
    expect(options.producer).toEqual({ connection })
    for (const opts of Object.values(options)) {
      expect(Object.values(opts)).not.toContain(undefined)
      expect(opts.connection).toBe(connection)
    }
  })

  it('carries the prefix, the telemetry and the connection flags to every object that takes them', () => {
    const plan = planOf({
      prefix: 'staging',
      telemetry,
      flags: { skipVersionCheck: true },
      queues: queuesOf(Emails),
      registrations: [declared(Emails)],
    })

    for (const opts of [plan.queueOptions(Emails), plan.workerOptions(Emails), plan.flowProducerOptions()]) {
      expect(opts).toMatchObject({ prefix: 'staging', telemetry, skipVersionCheck: true })
    }
    expect(plan.eventsOptions(Emails)).toEqual({
      connection,
      prefix: 'staging',
      skipVersionCheck: true,
      autorun: false,
    })
    expect(plan.producerOptions(Emails)).toEqual({ connection, prefix: 'staging', skipVersionCheck: true })
  })

  it('lets a queue, its events and its worker set their own connection flags', () => {
    const own = { skipVersionCheck: false }
    const plan = planOf({
      flags: { skipVersionCheck: true, skipWaitingForReady: true },
      queues: new Map([[Emails, { ...own, queueEvents: own }]]),
      registrations: [declared(Emails, own)],
    })

    for (const opts of [plan.queueOptions(Emails), plan.workerOptions(Emails), plan.eventsOptions(Emails)]) {
      expect(opts).toMatchObject({ skipVersionCheck: false, skipWaitingForReady: true })
    }
  })

  it('merges the job options key by key, the queue over the instance, and ignores undefined', () => {
    const settings: QueueSettings = {
      streams: { events: { maxLen: 10 } },
      defaultJobOptions: { attempts: 5, delay: undefined },
      queueEvents: { lastEventId: '0' },
    }
    const plan = planOf({
      defaultJobOptions: { attempts: 3, delay: 100, removeOnComplete: true },
      queues: new Map([[Emails, settings]]),
    })

    expect(plan.queueOptions(Emails)).toEqual({
      connection,
      streams: { events: { maxLen: 10 } },
      defaultJobOptions: { attempts: 5, delay: 100, removeOnComplete: true },
    })
  })

  it('merges the worker options key by key, the processor over the instance, and ignores undefined', () => {
    const plan = planOf({
      defaultWorkerOptions: { concurrency: 2, lockDuration: 60_000, maxStalledCount: 3 },
      queues: queuesOf(Emails),
      registrations: [declared(Emails, { concurrency: 10, lockDuration: undefined })],
    })

    expect(plan.workerOptions(Emails)).toEqual({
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
    const plan = planOf({
      defaultWorkerOptions: { settings: { repeatStrategy: instance, backoffStrategy } },
      queues: new Map<QueueRef, QueueSettings>([
        [Emails, { settings: { repeatStrategy } }],
        [Media, { settings: { repeatStrategy } }],
      ]),
      registrations: [declared(Emails), declared(Media, { settings: { repeatStrategy: instance } })],
    })

    expect(plan.workerOptions(Emails).settings).toEqual({ repeatStrategy, backoffStrategy })
    expect(plan.workerOptions(Media).settings).toEqual({ repeatStrategy: instance, backoffStrategy })
  })

  describe('connection', () => {
    const servers = {
      own: { host: 'own' },
      worker: { host: 'worker' },
      events: { host: 'events' },
      producer: { host: 'producer' },
      flow: { host: 'flow' },
      queue: { host: 'queue' },
      default: { host: 'default' },
    }

    it.each([
      ["the worker's own options", ['own', 'worker', 'queue', 'default'], servers.own],
      ["the queue's worker settings", ['worker', 'queue', 'default'], servers.worker],
      ["the queue's connection", ['queue', 'default'], servers.queue],
      ['the default worker options', ['default'], servers.default],
      ["the instance's connection", [], connection],
    ] as const)('of a worker is %s when no place before it names one', (_place, given, expected) => {
      const has = (place: string) => (given as readonly string[]).includes(place)
      const plan = planOf({
        defaultWorkerOptions: has('default') ? { connection: servers.default } : {},
        queues: new Map<QueueRef, QueueSettings>([
          [
            Emails,
            {
              ...(has('queue') && { connection: servers.queue }),
              ...(has('worker') && { worker: { connection: servers.worker } }),
            },
          ],
        ]),
        registrations: [declared(Emails, has('own') ? { connection: servers.own } : {})],
      })

      expect(plan.workerOptions(Emails).connection).toBe(expected)
    })

    it.each([
      ["the handler class's own options", ['own', 'events', 'queue'], servers.own],
      ["the queue's events settings", ['events', 'queue'], servers.events],
      ["the queue's connection", ['queue'], servers.queue],
      ["the instance's connection", [], connection],
    ] as const)('of queue events is %s when no place before it names one', (_place, given, expected) => {
      const has = (place: string) => (given as readonly string[]).includes(place)
      const plan = planOf({
        queues: new Map<QueueRef, QueueSettings>([
          [
            Emails,
            {
              ...(has('queue') && { connection: servers.queue }),
              ...(has('events') && { queueEvents: { connection: servers.events } }),
            },
          ],
        ]),
      })

      expect(plan.eventsOptions(Emails, has('own') ? { connection: servers.own } : {}).connection).toBe(expected)
    })

    it.each([
      ["the queue's events producer settings", ['producer', 'queue'], servers.producer],
      ["the queue's connection", ['queue'], servers.queue],
      ["the instance's connection", [], connection],
    ] as const)('of a queue events producer is %s when no place before it names one', (_place, given, expected) => {
      const has = (place: string) => (given as readonly string[]).includes(place)
      const plan = planOf({
        queues: new Map<QueueRef, QueueSettings>([
          [
            Emails,
            {
              ...(has('queue') && { connection: servers.queue }),
              ...(has('producer') && { queueEventsProducer: { connection: servers.producer } }),
            },
          ],
        ]),
      })

      expect(plan.producerOptions(Emails).connection).toBe(expected)
    })

    it('of a queue is its own, over the instance', () => {
      const plan = planOf({ queues: new Map<QueueRef, QueueSettings>([[Emails, { connection: servers.queue }]]) })

      expect(plan.queueOptions(Emails).connection).toBe(servers.queue)
    })

    it("of the flow producer is its own, and never a queue's", () => {
      const queues = new Map<QueueRef, QueueSettings>([[Emails, { connection: servers.queue }]])

      expect(planOf({ queues, flowProducer: { connection: servers.flow } }).flowProducerOptions().connection).toBe(
        servers.flow,
      )
      expect(planOf({ queues }).flowProducerOptions().connection).toBe(connection)
    })

    it("of a worker class is the one its decorator names, over the queue's", () => {
      const Mail = queue('mail', { welcome: job() })

      @QueueProcessor(Mail, { worker: { connection: servers.own } })
      class MailProcessor {
        @JobHandler(Mail.jobs.welcome)
        welcome(): void {}
      }

      const plan = planOf({
        queues: new Map<QueueRef, QueueSettings>([[Mail, { connection: servers.queue }]]),
        processors: [MailProcessor],
      })

      expect(plan.workerOptions(Mail).connection).toBe(servers.own)
    })

    it("of a handler class's queue events is the one its decorator names, over the queue's", () => {
      const Mail = queue('mail', { welcome: job() })

      @QueueEventsHandler(Mail, { queueEvents: { connection: servers.own } })
      class MailEvents {}

      const plan = planOf({
        queues: new Map<QueueRef, QueueSettings>([[Mail, { connection: servers.queue }]]),
        listeners: [MailEvents],
      })

      expect(plan.eventsOptions(Mail, plan.queues.get(Mail)!.listeners[0]!.settings).connection).toBe(servers.own)
    })

    it('given as a key is what the lookup returns for that key, in every object that takes one', () => {
      const keys = {
        queue: token<Redis>(Symbol('queue')),
        worker: token<Redis>(Symbol('worker')),
        events: token<Redis>(Symbol('events')),
        producer: token<Redis>(Symbol('producer')),
        flow: token<Redis>(Symbol('flow')),
      }
      const clients = new Map<unknown, Redis>(Object.values(keys).map(key => [key, {} as Redis]))
      const plan = planOf({
        lookup: key => clients.get(key)!,
        flowProducer: { connection: keys.flow },
        queues: new Map<QueueRef, QueueSettings>([
          [
            Emails,
            {
              connection: keys.queue,
              worker: { connection: keys.worker },
              queueEvents: { connection: keys.events },
              queueEventsProducer: { connection: keys.producer },
            },
          ],
        ]),
        registrations: [declared(Emails)],
      })

      expect(plan.queueOptions(Emails).connection).toBe(clients.get(keys.queue))
      expect(plan.workerOptions(Emails).connection).toBe(clients.get(keys.worker))
      expect(plan.eventsOptions(Emails).connection).toBe(clients.get(keys.events))
      expect(plan.producerOptions(Emails).connection).toBe(clients.get(keys.producer))
      expect(plan.flowProducerOptions().connection).toBe(clients.get(keys.flow))
    })

    it('left undefined, as a decorator function may leave it, keeps the one of the next place', () => {
      const unset = { connection: undefined }
      const plan = planOf({
        flowProducer: unset,
        queues: new Map<QueueRef, QueueSettings>([
          [Emails, { connection: servers.queue, worker: unset, queueEvents: unset, queueEventsProducer: unset }],
          [Media, unset],
        ]),
        registrations: [declared(Emails, unset), declared(Media, unset)],
      })

      for (const opts of [
        plan.workerOptions(Emails),
        plan.eventsOptions(Emails, unset),
        plan.producerOptions(Emails),
      ]) {
        expect(opts.connection).toBe(servers.queue)
      }
      for (const opts of [plan.queueOptions(Media), plan.workerOptions(Media), plan.flowProducerOptions()]) {
        expect(opts.connection).toBe(connection)
      }
    })

    it('comes with flags of its own for the events producer and the flow producer', () => {
      const flags = { skipVersionCheck: false, skipWaitingForReady: false }
      const plan = planOf({
        flags: { skipVersionCheck: true, skipWaitingForReady: true },
        flowProducer: flags,
        queues: new Map<QueueRef, QueueSettings>([[Emails, { queueEventsProducer: flags }]]),
      })

      expect(plan.producerOptions(Emails)).toMatchObject(flags)
      expect(plan.flowProducerOptions()).toMatchObject(flags)
    })

    it("keeps the instance's flags on every object that has a connection of its own", () => {
      const own = { connection: servers.own }
      const plan = planOf({
        flags: { skipVersionCheck: true },
        flowProducer: own,
        queues: new Map<QueueRef, QueueSettings>([[Emails, own]]),
        registrations: [declared(Emails)],
      })

      for (const opts of [
        plan.queueOptions(Emails),
        plan.workerOptions(Emails),
        plan.eventsOptions(Emails),
        plan.producerOptions(Emails),
        plan.flowProducerOptions(),
      ]) {
        expect(opts).toMatchObject({ ...own, skipVersionCheck: true })
      }
    })

    it("stays out of the queue's options when it belongs to the worker, the events or the events producer", () => {
      const plan = planOf({
        queues: new Map<QueueRef, QueueSettings>([
          [
            Emails,
            {
              connection: servers.queue,
              worker: { connection: servers.worker },
              queueEvents: { connection: servers.events },
              queueEventsProducer: { connection: servers.producer },
            },
          ],
        ]),
      })

      expect(plan.queueOptions(Emails)).toEqual({ connection: servers.queue, defaultJobOptions: {} })
    })

    it('is all that is read, with its flags, from an object that holds more, so no object leaves the prefix of its queue', () => {
      const shared = { connection: servers.own, skipVersionCheck: true, prefix: 'other', concurrency: 8 }
      const plan = planOf({
        defaultWorkerOptions: { concurrency: 2 },
        flowProducer: shared,
        queues: new Map<QueueRef, QueueSettings>([[Emails, { worker: shared, queueEventsProducer: shared }]]),
        registrations: [declared(Emails)],
      })
      const own = { connection: servers.own, skipVersionCheck: true }

      expect(plan.workerOptions(Emails)).toEqual({ ...own, concurrency: 2, settings: {}, autorun: false })
      expect(plan.producerOptions(Emails)).toEqual(own)
      expect(plan.flowProducerOptions()).toEqual(own)
    })

    it("keeps a queue's connection flags off its worker, its events and its events producer", () => {
      const plan = planOf({
        queues: new Map<QueueRef, QueueSettings>([[Emails, { skipWaitingForReady: true }]]),
        registrations: [declared(Emails)],
      })

      expect(plan.queueOptions(Emails)).toMatchObject({ skipWaitingForReady: true })
      for (const opts of [plan.workerOptions(Emails), plan.eventsOptions(Emails), plan.producerOptions(Emails)]) {
        expect(opts).not.toHaveProperty('skipWaitingForReady')
      }
    })

    it('hands the flags the queue sets for its worker to the worker only', () => {
      const plan = planOf({
        queues: new Map<QueueRef, QueueSettings>([[Emails, { worker: { skipVersionCheck: true } }]]),
        registrations: [declared(Emails)],
      })

      expect(plan.workerOptions(Emails)).toMatchObject({ skipVersionCheck: true })
      for (const opts of [
        plan.queueOptions(Emails),
        plan.eventsOptions(Emails),
        plan.producerOptions(Emails),
        plan.flowProducerOptions(),
      ]) {
        expect(opts).not.toHaveProperty('skipVersionCheck')
      }
    })
  })
})
