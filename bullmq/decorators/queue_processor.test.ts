import { createApplication } from '@caffeinejs/application'
import { Injectable } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { fakeBullMQ } from '../bullmq.testkit.js'
import { job, queue } from '../contract.js'
import { BullMQ } from '../feature.js'
import { JobHandler, QueueProcessor } from './index.js'

describe('QueueProcessor', () => {
  it('injects the dependencies and keeps the options given after them', async () => {
    const Emails = queue('emails', { welcome: job() })

    @Injectable()
    class Mailer {}

    @QueueProcessor(Emails, [Mailer], { worker: { concurrency: 5 } })
    class EmailProcessor {
      constructor(readonly mailer: Mailer) {}

      @JobHandler(Emails.jobs.welcome)
      welcome(): void {}
    }

    const { classes, workers } = fakeBullMQ()
    const app = createApplication({ logger: false }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'redis' }).queue(Emails)),
    )
    await app.run()

    expect(app.container.get(EmailProcessor).mailer).toBe(app.container.get(Mailer))
    expect(workers[0]!.opts.concurrency).toBe(5)
    await app.close()
  })
})
