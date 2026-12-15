import { CaffeineIoC, Lifetime, Scopes } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import type { JobProcessor } from '../config.js'
import { job, queue, type JobOf, type QueueRef } from '../contract.js'
import {
  JobHandler,
  OnJobError,
  OnQueueEvent,
  OnWorkerEvent,
  QueueEventsHandler,
  QueueProcessor,
} from '../decorators/index.js'
import { ErrBullMQConfiguration } from '../errors.js'
import { planQueueEvents, planWorkers, queuesOfClasses, type WorkerRegistration } from './plan.js'

// Every container here holds every class this file has decorated so far. A queue of its own keeps each test apart.
async function container(): Promise<CaffeineIoC> {
  const ioc = new CaffeineIoC()
  await ioc.init()
  return ioc
}

async function plan(queues: QueueRef[], registrations: WorkerRegistration[] = [], config: object = {}) {
  return planWorkers(await container(), new Set(queues), registrations, config)
}

function emails() {
  return queue('emails', { welcome: job<{ userID: string }>(), digest: job<{ day: string }, number>() })
}

const noop: JobProcessor = async () => undefined

describe('planWorkers', () => {
  it('maps each job, error and event to the method that takes it', async () => {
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
    void EmailProcessor

    const worker = (await plan([Emails])).get(Emails)!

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

  it('leaves a class of a queue this instance does not register to another instance', async () => {
    const Emails = emails()
    const Media = queue('media', { resize: job() })

    @QueueProcessor(Media)
    class MediaProcessor {
      @JobHandler(Media.jobs.resize)
      resize(): void {}
    }
    void MediaProcessor

    expect((await plan([Emails])).size).toBe(0)
    expect((await plan([Emails, Media])).get(Media)!.owner).toBe('MediaProcessor')
  })

  it('takes the handlers a processor inherits, the nearest declaration of a method first', async () => {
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
    void EmailProcessor

    expect((await plan([Emails])).get(Emails)!.work).toMatchObject({
      handlers: new Map([
        ['digest', 'digest'],
        ['welcome', 'welcome'],
      ]),
    })
  })

  it('writes the worker options from the application configuration', async () => {
    const Emails = queue('emails', { welcome: job() })
    const config = { emails: { concurrency: 7 } }
    let seen: unknown

    @QueueProcessor(Emails, {
      worker: (options, kit) => {
        seen = kit.config
        options.concurrency = (kit.config as typeof config).emails.concurrency
      },
    })
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }
    void EmailProcessor

    expect((await plan([Emails], [], config)).get(Emails)!.settings).toEqual({ concurrency: 7 })
    expect(seen).toBe(config)
  })

  it('keeps what a worker function threw as the cause', async () => {
    const Emails = queue('emails', { welcome: job() })
    const failure = new TypeError('no such key')

    @QueueProcessor(Emails, {
      worker: () => {
        throw failure
      },
    })
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }
    void EmailProcessor

    const error = await plan([Emails]).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(ErrBullMQConfiguration)
    expect((error as Error).cause).toBe(failure)
  })

  it.each([
    ['request-scoped processor: a job has no HTTP request', Scopes.REQUEST],
    ['refreshable processor: a refresh would destroy it under a running job', Scopes.REFRESH],
  ])('refuses a %s', async (_why, scope) => {
    const Emails = queue('emails', { welcome: job() })

    @QueueProcessor(Emails)
    @Lifetime(scope)
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }
    void EmailProcessor

    await expect(plan([Emails])).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('refuses a second processor of a queue, which would take the jobs of the first', async () => {
    const Emails = queue('emails', { welcome: job() })
    const work = { kind: 'functions' as const, handlers: new Map([['welcome', noop]]) }
    const registration = { queue: Emails, work, settings: {} }

    @QueueProcessor(Emails)
    class First {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }
    void First

    await expect(plan([Emails], [registration])).rejects.toBeInstanceOf(ErrBullMQConfiguration)

    const Others = queue('others', { welcome: job() })
    const other = { ...registration, queue: Others }
    await expect(plan([Others], [other])).resolves.toHaveProperty('size', 1)
    await expect(plan([Others], [other, other])).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('refuses a contract job nobody handles', async () => {
    const Emails = emails()

    @QueueProcessor(Emails)
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }
    void EmailProcessor

    await expect(plan([Emails])).rejects.toBeInstanceOf(ErrBullMQConfiguration)

    const Others = emails()
    const work = { kind: 'functions' as const, handlers: new Map([['welcome', noop]]) }
    await expect(plan([Others], [{ queue: Others, work, settings: {} }])).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('refuses a handler of another contract, even one of the same name', async () => {
    const Emails = queue('emails', { welcome: job() })
    const Copy = queue('emails', { welcome: job() })

    @QueueProcessor(Emails)
    class EmailProcessor {
      @JobHandler(Copy.jobs.welcome)
      welcome(): void {}
    }
    void EmailProcessor

    await expect(plan([Emails])).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('refuses two handlers of one job', async () => {
    const Emails = queue('emails', { welcome: job() })

    @QueueProcessor(Emails)
    class EmailProcessor {
      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}

      @JobHandler(Emails.jobs.welcome)
      again(): void {}
    }
    void EmailProcessor

    await expect(plan([Emails])).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })

  it('refuses two error methods of one error class', async () => {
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
    void EmailProcessor

    await expect(plan([Emails])).rejects.toBeInstanceOf(ErrBullMQConfiguration)
  })
})

describe('planQueueEvents', () => {
  it('plans every class of a registered queue, and only those', async () => {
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
    void [Audit, Metrics, Elsewhere]

    const plans = planQueueEvents(await container(), new Set([Emails]))

    expect([...plans.keys()]).toEqual([Emails])
    expect(plans.get(Emails)!.map(({ events }) => events)).toEqual([
      new Map([['onCompleted', 'completed']]),
      new Map([['onFailed', 'failed']]),
    ])
  })

  it('refuses a request-scoped class', async () => {
    const Emails = queue('emails', { welcome: job() })

    @QueueEventsHandler(Emails)
    @Lifetime(Scopes.REQUEST)
    class Audit {
      @OnQueueEvent('completed')
      onCompleted(): void {}
    }
    void Audit

    const ioc = await container()

    expect(() => planQueueEvents(ioc, new Set([Emails]))).toThrow(ErrBullMQConfiguration)
  })
})

describe('queuesOfClasses', () => {
  it('names every class with a queue, whichever instance registers it', async () => {
    const Emails = queue('emails', { welcome: job() })
    const Media = queue('media', { resize: job() })

    @QueueProcessor(Emails)
    class EmailProcessor {}

    @QueueEventsHandler(Media)
    class MediaEvents {}
    void [EmailProcessor, MediaEvents]

    const found = queuesOfClasses(await container())

    expect(found).toContainEqual({ owner: 'EmailProcessor', queue: Emails })
    expect(found).toContainEqual({ owner: 'MediaEvents', queue: Media })
  })
})
