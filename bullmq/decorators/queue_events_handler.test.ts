import { createApplication } from '@caffeinejs/application'
import { Injectable, Primary, Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { fakeBullMQ } from '../bullmq.testkit.js'
import { job, queue } from '../contract.js'
import { BullMQ } from '../feature.js'
import { OnQueueEvent, QueueEventsHandler } from './index.js'

// An application holds every class the file decorates: each test names its own by profile.

describe('QueueEventsHandler', () => {
  it('injects the dependencies and keeps the options given after them', async () => {
    const Emails = queue('emails', { welcome: job() })

    @Injectable()
    class Mailer {}

    @QueueEventsHandler(Emails, [Mailer], { queueEvents: { lastEventId: '7' } })
    @Profile('dependencies')
    class EmailEvents {
      constructor(readonly mailer: Mailer) {}

      @OnQueueEvent('completed')
      onCompleted(): void {}
    }

    const { classes, queueEvents } = fakeBullMQ()
    const app = createApplication({ logger: false, profiles: ['dependencies'] }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'redis' }).queue(Emails)),
    )
    await app.run()

    expect(app.container.get(EmailEvents).mailer).toBe(app.container.get(Mailer))
    expect(queueEvents[0]!.opts.lastEventId).toBe('7')
    await app.close()
  })

  it('lets two handlers each be the primary of what the application names', async () => {
    const Emails = queue('emails', { send: job() })
    const Invoices = queue('invoices', { send: job() })

    @QueueEventsHandler(Emails)
    @Primary()
    @Profile('primary')
    class EmailEvents {
      @OnQueueEvent('completed')
      onCompleted(): void {}
    }

    @QueueEventsHandler(Invoices)
    @Primary()
    @Profile('primary')
    class InvoiceEvents {
      @OnQueueEvent('completed')
      onCompleted(): void {}
    }
    void [EmailEvents, InvoiceEvents]

    const { classes, queueEvents } = fakeBullMQ()
    const app = createApplication({ logger: false, profiles: ['primary'] }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'redis' }).queue(Emails).queue(Invoices)),
    )
    await app.run()

    expect(queueEvents.map(({ name }) => name)).toEqual(['emails', 'invoices'])
    await app.close()
  })
})
