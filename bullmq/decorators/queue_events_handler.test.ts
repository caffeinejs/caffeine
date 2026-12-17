import { createApplication } from '@caffeinejs/application'
import { Primary } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { fakeBullMQ } from '../bullmq.testkit.js'
import { job, queue } from '../contract.js'
import { BullMQ } from '../feature.js'
import { OnQueueEvent, QueueEventsHandler } from './index.js'

describe('QueueEventsHandler', () => {
  it('lets two handlers each be the primary of what the application names', async () => {
    const Emails = queue('emails', { send: job() })
    const Invoices = queue('invoices', { send: job() })

    @QueueEventsHandler(Emails)
    @Primary()
    class EmailEvents {
      @OnQueueEvent('completed')
      onCompleted(): void {}
    }

    @QueueEventsHandler(Invoices)
    @Primary()
    class InvoiceEvents {
      @OnQueueEvent('completed')
      onCompleted(): void {}
    }
    void [EmailEvents, InvoiceEvents]

    const { classes, queueEvents } = fakeBullMQ()
    const app = createApplication({ logger: false }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'redis' }).queue(Emails).queue(Invoices)),
    )
    await app.run()

    expect(queueEvents.map(({ name }) => name)).toEqual(['emails', 'invoices'])
    await app.close()
  })
})
