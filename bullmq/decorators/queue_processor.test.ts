import { createApplication } from '@caffeinejs/application'
import { $i, Injectable, Named, Primary, Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { fakeBullMQ } from '../bullmq.testkit.js'
import { job, queue } from '../contract.js'
import { BullMQ } from '../feature.js'
import { JobHandler, QueueProcessor } from './index.js'

// An application holds every class the file decorates: each test names its own by profile.

describe('QueueProcessor', () => {
  it('injects the dependencies and keeps the options given after them', async () => {
    const Emails = queue('emails', { welcome: job() })

    @Injectable()
    class Mailer {}

    @QueueProcessor(Emails, [Mailer], { worker: { concurrency: 5 } })
    @Profile('dependencies')
    class EmailProcessor {
      constructor(readonly mailer: Mailer) {}

      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    const { classes, workers } = fakeBullMQ()
    const app = createApplication({ logger: false, profiles: ['dependencies'] }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'redis' }).queue(Emails)),
    )
    await app.run()

    expect(app.container.get(EmailProcessor).mailer).toBe(app.container.get(Mailer))
    expect(workers[0]!.opts.concurrency).toBe(5)
    await app.close()
  })

  it('lets two processors each be the primary of what the application names', async () => {
    const Emails = queue('emails', { send: job() })
    const Invoices = queue('invoices', { send: job() })

    @QueueProcessor(Emails)
    @Primary()
    @Profile('primary')
    class EmailProcessor {
      @JobHandler(Emails.jobs.send)
      send(): void {}
    }

    @QueueProcessor(Invoices)
    @Primary()
    @Profile('primary')
    class InvoiceProcessor {
      @JobHandler(Invoices.jobs.send)
      send(): void {}
    }
    void [EmailProcessor, InvoiceProcessor]

    const { classes, workers } = fakeBullMQ()
    const app = createApplication({ logger: false, profiles: ['primary'] }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'redis' }).queue(Emails).queue(Invoices)),
    )
    await app.run()

    expect(workers.map(({ name }) => name)).toEqual(['emails', 'invoices'])
    await app.close()
  })

  it('leaves the first name of a class to the application, wherever its decorator is written', async () => {
    const Emails = queue('emails', { send: job() })
    const Invoices = queue('invoices', { send: job() })
    abstract class Sender {
      abstract send(): void
    }

    @Named('above')
    @QueueProcessor(Emails)
    @Profile('names')
    class EmailProcessor extends Sender {
      @JobHandler(Emails.jobs.send)
      send(): void {}
    }

    @QueueProcessor(Invoices)
    @Named('below')
    @Profile('names')
    class InvoiceProcessor extends Sender {
      @JobHandler(Invoices.jobs.send)
      send(): void {}
    }

    @Injectable([$i.mapped(Sender)])
    @Profile('names')
    class Senders {
      constructor(readonly byName: Map<string, Sender>) {}
    }

    const app = createApplication({ logger: false, profiles: ['names'] }).install(
      BullMQ(b => b.backend(fakeBullMQ().classes).connection({ host: 'redis' }).queue(Emails).queue(Invoices)),
    )
    await app.bootstrap()
    const { container } = app

    const { byName } = container.get(Senders)

    expect([...byName.keys()]).toEqual(['above', 'below'])
    expect(byName.get('above')).toBe(container.get(EmailProcessor))
    expect(byName.get('below')).toBe(container.get(InvoiceProcessor))
    await app.close()
  })
})
