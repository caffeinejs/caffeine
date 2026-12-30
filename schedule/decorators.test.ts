import { type Application, createApplication } from '@caffeinejs/application'
import { CaffeineIoC, Injectable, Profile, token } from '@caffeinejs/di'
import { Minute } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { Cron, Every, ScheduledJobs } from './decorators.js'
import { Schedule } from './feature.js'
import { Scheduler } from './scheduler.js'

// Paused, so that `trigger` alone runs them.
const options = { paused: true }

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const close of opened.splice(0)) {
    await close()
  }
})

async function run(profile: string, container = new CaffeineIoC({ profiles: [profile] })): Promise<Application> {
  const app = createApplication({ container })
    .install(Schedule())
    .shutdown(s => s.drainDelay(0).signals(false))
  opened.push(() => app.close())
  await app.run()

  return app
}

describe('ScheduledJobs', () => {
  it('runs the jobs of a decorated class, built with its dependencies', async () => {
    const ran: Array<[string, Store]> = []

    @Injectable()
    @Profile('dependencies')
    class Store {}

    @ScheduledJobs([Store])
    @Profile('dependencies')
    class Jobs {
      constructor(readonly store: Store) {}

      @Cron('cron', '0 3 * * *', options)
      cron(): void {
        ran.push(['cron', this.store])
      }

      @Every('every', Minute, options)
      every(): void {
        ran.push(['every', this.store])
      }
    }
    void Jobs

    const app = await run('dependencies')
    const scheduler = app.container.get(Scheduler)

    await expect(scheduler.trigger('cron')).resolves.toEqual({ executed: true })
    await expect(scheduler.trigger('every')).resolves.toEqual({ executed: true })

    const store = app.container.get(Store)
    expect(ran.map(([name]) => name)).toEqual(['cron', 'every'])
    expect(ran[0]![1]).toBe(store)
    expect(ran[1]![1]).toBe(store)
  })

  it('leaves out the jobs of a class without the decorator', async () => {
    @Injectable()
    @Profile('undecorated')
    class Plain {
      @Cron('left.out', '0 3 * * *', options)
      run(): void {}
    }

    @ScheduledJobs()
    @Profile('undecorated')
    class Jobs {
      @Cron('listed', '0 3 * * *', options)
      run(): void {}
    }
    void Plain
    void Jobs

    const app = await run('undecorated')

    expect([...app.container.get(Scheduler).jobs.keys()]).toEqual(['listed'])
  })

  it('runs the jobs a class inherits', async () => {
    let runs = 0

    class Base {
      @Every('inherited', Minute, options)
      inherited(): void {
        runs++
      }
    }

    @ScheduledJobs()
    @Profile('inherits')
    class Jobs extends Base {
      @Cron('own', '0 3 * * *', options)
      own(): void {}
    }
    void Jobs

    const app = await run('inherits')
    const scheduler = app.container.get(Scheduler)
    await scheduler.trigger('inherited')

    expect([...scheduler.jobs.keys()].toSorted()).toEqual(['inherited', 'own'])
    expect(runs).toBe(1)
  })

  it('runs a job once when its class is also bound by hand under a token', async () => {
    const ran: Jobs[] = []

    @ScheduledJobs()
    @Profile('bound-twice')
    class Jobs {
      @Every('a', Minute, options)
      run(): void {
        ran.push(this)
      }
    }

    const container = new CaffeineIoC({ profiles: ['bound-twice'] })
    container.bind(token<Jobs>(Symbol('jobs')), t => t.toClass(Jobs))
    const app = await run('bound-twice', container)
    await app.container.get(Scheduler).trigger('a')

    expect(ran).toHaveLength(1)
    expect(ran[0]).toBe(app.container.get(Jobs))
  })
})
