import { createApplication } from '@caffeinejs/application'
import { Injectable, type OnDestroy, Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { fakeBullMQ } from '../bullmq.testkit.js'
import { job, queue } from '../contract.js'
import { BullMQ } from '../feature.js'
import { JobHandler, JobScoped, QueueProcessor } from './index.js'

// An application holds every class the file decorates: each test names its own by profile.

describe('JobScoped', () => {
  it('gives a component and a processor one instance per job, destroyed when the job ends', async () => {
    const Emails = queue('emails', { welcome: job() })
    const trace: string[] = []
    let units = 0
    let processors = 0

    @Injectable()
    @JobScoped()
    @Profile('job-scoped')
    class Unit implements OnDestroy {
      readonly id = ++units

      onDestroy(): void {
        trace.push(`destroy unit ${this.id}`)
      }
    }

    @QueueProcessor(Emails, [Unit])
    @JobScoped()
    @Profile('job-scoped')
    class Processor implements OnDestroy {
      readonly id = ++processors

      constructor(readonly unit: Unit) {}

      @JobHandler(Emails.jobs.welcome)
      welcome(): void {
        trace.push(`work ${this.id} ${this.unit.id} ${app.container.get(Processor) === this}`)
      }

      onDestroy(): void {
        trace.push(`destroy processor ${this.id}`)
      }
    }

    const { classes, workers } = fakeBullMQ()
    const app = createApplication({ logger: false, profiles: ['job-scoped'] }).install(
      BullMQ(b => b.backend(classes).connection({ host: 'redis' }).queue(Emails)),
    )
    await app.run()

    await workers[0]!.deliver({ id: '1', name: 'welcome' })
    await workers[0]!.deliver({ id: '2', name: 'welcome' })

    expect(trace).toEqual([
      'work 1 1 true',
      'destroy processor 1',
      'destroy unit 1',
      'work 2 2 true',
      'destroy processor 2',
      'destroy unit 2',
    ])
    await app.close()
  })
})
