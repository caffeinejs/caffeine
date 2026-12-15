import { createApplication, kFeatureName } from '@caffeinejs/application'
import { ErrDuplicateBinding, Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { fakeBullMQ } from './bullmq.testkit.js'
import { job, queue } from './contract.js'
import { JobHandler, QueueEventsHandler, QueueProcessor } from './decorators/index.js'
import { ErrBullMQConfiguration } from './errors.js'
import { BullMQ } from './feature.js'
import { $flowProducer, $queue } from './tokens.js'

const Emails = queue('emails', { welcome: job<{ userID: string }>() })
const Reports = queue('reports', { weekly: job() })

@QueueProcessor(Emails)
@Profile('feature-processor')
class EmailProcessor {
  @JobHandler(Emails.jobs.welcome)
  welcome(): void {}
}
void EmailProcessor

@QueueEventsHandler(Emails)
@Profile('feature-events')
class EmailEvents {}
void EmailEvents

describe('BullMQ()', () => {
  it('is named after its instance, so an application installs each one once', () => {
    expect(BullMQ()[kFeatureName]).toBe('bullmq')
    expect(BullMQ(b => b.workers(false))[kFeatureName]).toBe('bullmq')
    expect(BullMQ('reports')[kFeatureName]).toBe('bullmq:reports')
    expect(BullMQ('reports', b => b.workers(false))[kFeatureName]).toBe('bullmq:reports')
  })

  it('keeps the connection, the prefix and the objects of each instance apart', async () => {
    const main = fakeBullMQ()
    const reports = fakeBullMQ()
    const app = createApplication()
      .install(BullMQ(b => b.backend(main.classes).connection({ host: 'main' }).prefix('a').queue(Emails)))
      .install(BullMQ('reports', b => b.backend(reports.classes).connection({ host: 'reports' }).queue(Reports)))
    await app.bootstrap()

    const { container } = app
    expect(container.get($queue(Emails))).toBe(main.queues[0])
    expect(container.get($queue(Reports))).toBe(reports.queues[0])
    expect(container.get($flowProducer())).toBe(main.flowProducers[0])
    expect(container.get($flowProducer('reports'))).toBe(reports.flowProducers[0])
    expect(main.queues[0]!.opts).toMatchObject({ connection: { host: 'main' }, prefix: 'a' })
    expect(reports.queues[0]!.opts).toMatchObject({ connection: { host: 'reports' } })
    expect(reports.queues[0]!.opts).not.toHaveProperty('prefix')

    await app.close()
  })

  it('refuses one contract on two instances: its key could name only one of them', async () => {
    const { classes } = fakeBullMQ()
    const app = createApplication()
      .install(BullMQ(b => b.backend(classes).connection({ host: 'main' }).queue(Emails)))
      .install(BullMQ('reports', b => b.backend(classes).connection({ host: 'reports' }).queue(Emails)))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrDuplicateBinding)
  })

  it.each(['feature-processor', 'feature-events'])(
    'refuses a class whose queue no instance registers, which would stay idle (%s)',
    async profile => {
      const { classes } = fakeBullMQ()
      const app = createApplication({ profiles: [profile] })
        .install(BullMQ(b => b.backend(classes).connection({ host: 'main' })))
        .install(BullMQ('reports', b => b.backend(classes).connection({ host: 'reports' }).queue(Reports)))

      await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrBullMQConfiguration)
    },
  )

  it('takes a class whose queue another instance registers', async () => {
    const { classes, workers } = fakeBullMQ()
    const app = createApplication({ profiles: ['feature-processor'] })
      .install(BullMQ(b => b.backend(classes).connection({ host: 'main' })))
      .install(BullMQ('emails', b => b.backend(classes).connection({ host: 'emails' }).queue(Emails)))

    await app.run()

    expect(workers.map(({ opts }) => opts.connection)).toEqual([{ host: 'emails' }])
    await app.close()
  })
})
