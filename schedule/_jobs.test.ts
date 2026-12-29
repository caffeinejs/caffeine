import { createApplication, type FeatureConfigureKit, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { bindScope, CaffeineIoC, type Container, type Scope, Scopes, token, unbindScope } from '@caffeinejs/di'
import { Day, Hour, Minute, Second } from '@caffeinejs/std/duration'
import { Cron as Croner } from 'croner'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Cron, type CronSettings, Every, type EverySettings } from './decorators.js'
import { ErrScheduleConfiguration } from './errors.js'
import { Schedule, type ScheduleConfigurer } from './feature.js'
import { type ScheduledRun, Scheduler } from './scheduler.js'

const NOW = Date.UTC(2026, 11, 29, 10, 0)

const schema = $t.Object(
  {
    app: $t.Object(
      {
        cron: $t.Optional($t.String()),
        every: $t.Optional($t.Duration()),
        timezone: $t.Optional($t.String()),
        on: $t.Optional($t.Boolean()),
      },
      { default: {} },
    ),
  },
  { default: {} },
)

type AppConfig = InferSchema<typeof schema>

type Kit = Pick<FeatureConfigureKit<AppConfig>, 'config'>

interface Options {
  bind: (container: Container) => void
  schedule?: ScheduleConfigurer<AppConfig>
  tree?: Record<string, unknown>
  lazy?: boolean
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close()
  }
})

function newApp({ bind, schedule, tree = {}, lazy }: Options) {
  const config = newConfiguration(schema)
    .source(new InlineConfigSource({ app: tree }))
    .build().config
  const app = createApplication({ container: new CaffeineIoC({ decorators: false, lazy }), config })
    .install(Schedule<AppConfig>(schedule))
    .shutdown(s => s.drainDelay(0).signals(false))
  bind(app.container)
  opened.push(() => app.close())

  return app
}

function bound(...classes: Array<new () => object>) {
  return (container: Container) => {
    for (const type of classes) {
      container.bind(type, t => t.toSelf())
    }
  }
}

/** Boots and runs the application with the clock standing at `now`, and hands back its scheduler. */
async function run(options: Options, now = NOW): Promise<Scheduler> {
  const app = newApp(options)
  await app.bootstrap()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now })
  await app.run()

  return app.container.get(Scheduler)
}

function nextRuns(scheduler: Scheduler): Record<string, string | undefined> {
  return Object.fromEntries([...scheduler.jobs].map(([name, job]) => [name, job.nextRun()?.toISOString()]))
}

async function refused(options: Options): Promise<Error> {
  const err: unknown = await newApp(options)
    .bootstrap()
    .catch((e: unknown) => e)

  expect(err).toBeInstanceOf(ErrScheduleConfiguration)
  expect(err).toMatchObject({ code: 'ERR_SCHEDULE_CONFIGURATION' })

  return err as Error
}

function cronJob(expression: unknown, options?: { timezone?: string; paused?: boolean }) {
  class Jobs {
    @Cron('a', expression as string, options)
    run(): void {}
  }

  return Jobs
}

function everyJob(interval: number) {
  class Jobs {
    @Every('a', interval)
    run(): void {}
  }

  return Jobs
}

describe('planJobs lookup', () => {
  it('lists own and inherited jobs, and those of a class a factory builds', async () => {
    class Base {
      @Every('inherited', Minute)
      inherited(): void {}
    }

    class Derived extends Base {
      @Cron('own', '0 3 * * *')
      own(): void {}
    }

    class Made {
      @Every('made', Minute)
      made(): void {}
    }

    const app = newApp({
      bind: container => {
        container.bind(Derived, t => t.toSelf())
        container.bind(Made, t => t.toFunction(() => new Made()))
      },
    })
    await app.bootstrap()

    const names = [...app.container.get(Scheduler).jobs.keys()]

    expect(names.toSorted()).toEqual(['inherited', 'made', 'own'])
  })

  it('lists the jobs of a class bound under a token or an abstract class', async () => {
    abstract class Port {
      abstract run(): void
    }

    class Adapter extends Port {
      @Every('port', Minute)
      run(): void {}
    }

    class Named {
      @Every('token', Minute)
      run(): void {}
    }

    const app = newApp({
      bind: container => {
        container.bind(Port, t => t.toClass(Adapter))
        container.bind(token<Named>(Symbol('named')), t => t.toClass(Named))
      },
    })
    await app.bootstrap()

    const names = [...app.container.get(Scheduler).jobs.keys()]

    expect(names.toSorted()).toEqual(['port', 'token'])
  })

  it('runs both jobs of a method that is a cron job and an interval', async () => {
    let runs = 0

    class Jobs {
      @Cron('cron', '*/5 * * * *')
      @Every('every', 5 * Minute)
      run(): void {
        runs++
      }
    }

    const scheduler = await run({ bind: bound(Jobs) })
    await vi.advanceTimersByTimeAsync(5 * Minute)

    expect(Object.keys(nextRuns(scheduler)).toSorted()).toEqual(['cron', 'every'])
    expect(runs).toBe(2)
  })

  it('runs an interval on its multiples, whenever the application starts', async () => {
    const runs: string[] = []

    class Jobs {
      @Every('a', 5 * Minute)
      run(): void {
        runs.push(new Date().toISOString())
      }
    }

    await run({ bind: bound(Jobs) }, NOW + 2 * Minute)
    await vi.advanceTimersByTimeAsync(10 * Minute)

    expect(runs).toEqual(['2026-12-29T10:05:00.000Z', '2026-12-29T10:10:00.000Z'])
  })

  it('keeps an interval an interval when its options carry the settings of a cron job', async () => {
    const shared = { paused: false, expression: '0 3 * * *', interval: 15 * Minute, utcOffset: 60 }

    class Jobs {
      @Every('a', 5 * Minute, shared)
      run(): void {}
    }

    const scheduler = await run({ bind: bound(Jobs) })

    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-29T10:05:00.000Z' })
  })

  it('reads the expression, the interval, the timezone and paused from the configuration', async () => {
    class Jobs {
      @Cron('cron', (job, { config }: Kit) => {
        job.expression = config.app.cron!
        job.timezone = config.app.timezone
      })
      cron(): void {}

      @Every('every', (job, { config }: Kit) => {
        job.interval = config.app.every!
      })
      every(): void {}

      @Every('off', Minute, (job, { config }: Kit) => {
        job.paused = !config.app.on
      })
      off(): void {}
    }

    const scheduler = await run({
      bind: bound(Jobs),
      tree: { cron: '0 12 * * *', every: '15m', timezone: 'Asia/Tokyo', on: false },
    })

    expect(nextRuns(scheduler)).toStrictEqual({
      cron: '2026-12-30T03:00:00.000Z',
      every: '2026-12-29T10:15:00.000Z',
      off: '2026-12-29T10:01:00.000Z',
    })
    expect(scheduler.jobs.get('off')!.isRunning()).toBe(false)
    expect(scheduler.jobs.get('every')!.isRunning()).toBe(true)
  })

  it('takes a setting the configuration does not have as left out', async () => {
    class Jobs {
      @Cron('a', '0 3 * * *', (job, { config }: Kit) => {
        job.timezone = config.app.timezone
        job.paused = config.app.on
      })
      run(): void {}
    }

    const scheduler = await run({ bind: bound(Jobs), schedule: s => s.timezone('Asia/Tokyo') })

    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-29T18:00:00.000Z' })
    expect(scheduler.jobs.get('a')!.isRunning()).toBe(true)
  })

  it('shows a callback the expression given beside it, which it may replace', async () => {
    const seen: unknown[] = []

    class Jobs {
      @Cron('a', '0 3 * * *', job => {
        seen.push(job.expression)
        job.expression = '0 12 * * *'
      })
      run(): void {}
    }

    const scheduler = await run({ bind: bound(Jobs), schedule: s => s.timezone('UTC') })

    expect(seen).toEqual(['0 3 * * *'])
    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-29T12:00:00.000Z' })
  })

  it('counts an interval no expression can say on its multiples', async () => {
    const runs: number[] = []

    class Jobs {
      @Every('a', 7 * Minute)
      run(): void {
        runs.push(Date.now())
      }
    }

    // `bootstrap()` has read the real clock by now, so the faked time must be later.
    await run({ bind: bound(Jobs) }, (Math.floor(Date.now() / Day) + 1) * Day)
    await vi.advanceTimersByTimeAsync(21 * Minute)

    expect(runs).toHaveLength(3)
    expect(runs.map(time => time % (7 * Minute))).toEqual([0, 0, 0])
  })
})

describe('planJobs settings', () => {
  // None is croner's default.
  const context = { region: 'eu' }
  const received: unknown[] = []
  const protect = (): void => {}
  const every = {
    paused: true,
    maxRuns: 3,
    startAt: '2027-01-05T00:00:00',
    stopAt: '2027-02-05T00:00:00',
    protect,
    unref: true,
    context,
  }
  const cron = {
    ...every,
    interval: 2 * Hour,
    utcOffset: 60,
    dayOffset: 1,
    domAndDow: true,
    mode: '5-part' as const,
    alternativeWeekdays: true,
    sloppyRanges: true,
    fixedTimeRule: 'no-wildcard' as const,
    allowPast: true,
  }

  class Jobs {
    @Cron('cron.options', '0 3 * * *', cron)
    cronOptions(_run: ScheduledRun, given: typeof context): void {
      received.push(given)
    }

    @Cron(
      'cron.callback',
      (job: CronSettings<typeof context>) => void Object.assign(job, cron, { expression: '0 3 * * *' }),
    )
    cronCallback(_run: ScheduledRun, given: typeof context): void {
      received.push(given)
    }

    @Every('every.options', 5 * Minute, every)
    everyOptions(_run: ScheduledRun, given: typeof context): void {
      received.push(given)
    }

    @Every(
      'every.callback',
      (job: EverySettings<typeof context>) => void Object.assign(job, every, { interval: 5 * Minute }),
    )
    everyCallback(_run: ScheduledRun, given: typeof context): void {
      received.push(given)
    }
  }

  it.each([
    ['cron.options', '0 3 * * *', { ...cron, interval: (2 * Hour) / Second }],
    ['cron.callback', '0 3 * * *', { ...cron, interval: (2 * Hour) / Second }],
    ['every.options', '*/5 * * * *', { ...every, timezone: 'UTC' }],
    ['every.callback', '*/5 * * * *', { ...every, timezone: 'UTC' }],
  ])('hands croner every setting of %s, and the method its context', async (name, expression, options) => {
    const scheduler = await run({ bind: bound(Jobs), schedule: s => s.timezone('Asia/Tokyo') })

    const job = scheduler.jobs.get(name)!

    expect(job.options).toEqual(new Croner(expression, options).options)
    expect(job.runsLeft()).toBe(3)

    received.length = 0
    await scheduler.trigger(name)
    expect(received).toHaveLength(1)
    expect(received[0]).toBe(context)
  })
})

describe('planJobs timezones', () => {
  it('prefers the timezone of a job over the one of the application', async () => {
    class Jobs {
      @Cron('own', '0 3 * * *', { timezone: 'America/New_York' })
      own(): void {}

      @Cron('shared', '0 3 * * *')
      shared(): void {}
    }

    const scheduler = await run({ bind: bound(Jobs), schedule: s => s.timezone('Asia/Tokyo') })

    expect(nextRuns(scheduler)).toEqual({ own: '2026-12-30T08:00:00.000Z', shared: '2026-12-29T18:00:00.000Z' })
  })

  it('keeps an interval in UTC, whatever the timezone of the application', async () => {
    class Jobs {
      @Every('a', Day)
      run(): void {}
    }

    const scheduler = await run({ bind: bound(Jobs), schedule: s => s.timezone('Asia/Kolkata') })

    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-30T00:00:00.000Z' })
  })

  it.each([
    {
      title: 'runs a time that does not exist at the end of the gap',
      expression: '30 2 * * *',
      from: Date.UTC(2027, 2, 14, 5),
      drive: 4 * Hour,
      expected: ['2027-03-14T07:00:00.000Z'],
    },
    {
      title: 'runs a repeated time once',
      expression: '30 1 * * *',
      from: Date.UTC(2027, 10, 7, 4),
      drive: 20 * Hour,
      expected: ['2027-11-07T05:30:00.000Z'],
    },
    {
      title: 'runs a repeated time of a list twice',
      expression: '30 1,13 * * *',
      from: Date.UTC(2027, 10, 7, 4),
      drive: 15 * Hour,
      expected: ['2027-11-07T05:30:00.000Z', '2027-11-07T06:30:00.000Z', '2027-11-07T18:30:00.000Z'],
    },
  ])('$title as clocks change', async ({ expression, from, drive, expected }) => {
    const runs: string[] = []

    class Jobs {
      @Cron('a', expression, { timezone: 'America/New_York' })
      run(): void {
        runs.push(new Date().toISOString())
      }
    }

    await run({ bind: bound(Jobs) }, from)
    await vi.advanceTimersByTimeAsync(drive)

    expect(runs).toEqual(expected)
  })
})

describe('planJobs paused jobs', () => {
  it('lists its next run, does not run it on time and runs it on demand', async () => {
    let runs = 0

    class Jobs {
      @Cron('a', '0 3 * * *', { paused: true })
      run(): void {
        runs++
      }
    }

    const scheduler = await run({ bind: bound(Jobs), schedule: s => s.timezone('UTC') })
    await vi.advanceTimersByTimeAsync(Day)

    expect(nextRuns(scheduler)).toStrictEqual({ a: '2026-12-31T03:00:00.000Z' })
    expect(runs).toBe(0)
    await expect(scheduler.trigger('a')).resolves.toEqual({ executed: true })
    expect(runs).toBe(1)
  })

  it('refuses a wrong expression all the same', async () => {
    await refused({ bind: bound(cronJob('nonsense', { paused: true })) })
  })
})

describe('planJobs refusals', () => {
  it.each([
    ['an expression that is not one', cronJob('nonsense')],
    ['an unknown timezone', cronJob('0 3 * * *', { timezone: 'Mars/Olympus' })],
    ['an interval that is not whole seconds', everyJob(1500)],
  ])('refuses %s', async (_, type) => {
    await refused({ bind: bound(type) })
  })

  it('refuses an expression the configuration does not set', async () => {
    class Jobs {
      @Cron('a', (job, { config }: Kit) => {
        job.expression = config.app.cron!
      })
      run(): void {}
    }

    await refused({ bind: bound(Jobs) })
  })

  it('refuses a callback that sets no expression', async () => {
    class Jobs {
      @Cron('a', () => {})
      run(): void {}
    }

    await refused({ bind: bound(Jobs) })
  })

  it('refuses a callback that sets no interval', async () => {
    class Jobs {
      @Every('a', () => {})
      run(): void {}
    }

    await refused({ bind: bound(Jobs) })
  })

  it('fails start-up with what a callback throws', async () => {
    const err = new Error('boom')

    class Jobs {
      @Cron('a', '0 3 * * *', () => {
        throw err
      })
      run(): void {}
    }

    await expect(newApp({ bind: bound(Jobs) }).bootstrap()).rejects.toBe(err)
  })

  it('refuses one name in two classes', async () => {
    await refused({ bind: bound(cronJob('0 3 * * *'), everyJob(Minute)) })
  })

  it('refuses one name for a cron job and an interval of one class', async () => {
    class Jobs {
      @Cron('a', '0 3 * * *')
      cron(): void {}

      @Every('a', Minute)
      every(): void {}
    }

    await refused({ bind: bound(Jobs) })
  })

  it.each([
    ['transient', Scopes.TRANSIENT],
    ['request-scoped', Scopes.REQUEST],
    ['refresh-scoped', Scopes.REFRESH],
  ])('refuses a job in a %s class, naming both', async (_, scope) => {
    const Jobs = everyJob(Minute)

    const err = await refused({ bind: container => void container.bind(Jobs, t => t.toSelf().lifetime(scope)) })

    expect(err.message).toContain('"Jobs"')
    expect(err.message).toContain('"a"')
  })

  it('refuses a job in a class of a custom scope', async () => {
    const custom = token<Scope>(Symbol('custom'))
    bindScope(custom, () => ({
      lazy: true,
      durable: false,
      provide: (ctx, factory) => factory(ctx),
      cachedInstance: () => undefined,
      reset: () => undefined,
      instances: () => [],
      clear: () => undefined,
      configure: () => undefined,
    }))

    try {
      const Jobs = everyJob(Minute)

      await refused({ bind: container => void container.bind(Jobs, t => t.toSelf().lifetime(custom)) })
    } finally {
      unbindScope(custom)
    }
  })

  it('refuses an unknown timezone of the application', async () => {
    await refused({ bind: bound(cronJob('0 3 * * *')), schedule: s => s.timezone('Mars/Olympus') })
  })

  it('refuses a wrong expression at start-up in a lazy container too', async () => {
    await refused({ bind: bound(cronJob('nonsense')), lazy: true })
  })
})
