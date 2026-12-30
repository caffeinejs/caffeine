import { job, JobHandler, queue, QueueProcessor } from '@caffeinejs/bullmq'
import { Controller, createWebApplication, Get } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Every, Schedule, ScheduledJobs, Scheduler } from '@caffeinejs/schedule'
import { Minute } from '@caffeinejs/std/duration'
import { expect, it } from 'vitest'

/** `@ScheduledJobs` beside the class decorators of other packages, above and below them. */

// Paused, so that `trigger` alone runs them.
const options = { paused: true }
const Emails = queue('emails', { welcome: job() })
const ran: unknown[] = []

@ScheduledJobs([Scheduler])
@Controller('/above', [Scheduler])
class Above {
  constructor(readonly scheduler: Scheduler) {}

  @Get('/')
  get() {
    ran.push(this)
    return {}
  }

  @Every('above', Minute, options)
  run(): void {
    ran.push(this)
  }
}

@Controller('/below', [Scheduler])
@ScheduledJobs([Scheduler])
class Below {
  constructor(readonly scheduler: Scheduler) {}

  @Get('/')
  get() {
    ran.push(this)
    return {}
  }

  @Every('below', Minute, options)
  run(): void {
    ran.push(this)
  }
}

@ScheduledJobs([Scheduler])
@QueueProcessor(Emails, [Scheduler])
class Processor {
  constructor(readonly scheduler: Scheduler) {}

  @JobHandler(Emails.jobs.welcome)
  welcome(): void {}

  @Every('processor', Minute, options)
  run(): void {
    ran.push(this)
  }
}

it('runs the scheduled jobs of a class that is also a controller or a queue processor', async ({ onTestFinished }) => {
  const app = createWebApplication({ adapter: node() })
    .install(Schedule())
    .shutdown(s => s.drainDelay(0).signals(false))
  onTestFinished(async () => {
    await app.close()
  })
  await app.run({ port: 0 })
  const scheduler = app.container.get(Scheduler)

  expect((await app.request('/above')).status).toBe(200)
  await scheduler.trigger('above')
  expect((await app.request('/below')).status).toBe(200)
  await scheduler.trigger('below')
  await scheduler.trigger('processor')

  const above = app.container.get(Above)
  const below = app.container.get(Below)
  const processor = app.container.get(Processor)
  expect(ran).toHaveLength(5)
  for (const [index, instance] of [above, above, below, below, processor].entries()) {
    expect(ran[index]).toBe(instance)
    expect(instance.scheduler).toBe(scheduler)
  }
})
