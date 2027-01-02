import { createApplication, type FeatureConfigureKit, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { bindScope, CaffeineIoC, Lifetime, Profile, type Scope, Scopes, token, unbindScope } from '@caffeinejs/di'
import { Day, Hour, Minute, Second } from '@caffeinejs/std/duration'
import { Cron as Croner } from 'croner'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Cron, type CronSettings, Every, type EverySettings, ScheduledJobs } from './decorators.js'
import { OnJobError } from './error_handler.js'
import { ErrScheduleConfiguration } from './errors.js'
import { Schedule, type ScheduleConfigurer } from './feature.js'
import { MemoryLock } from './lock.testkit.js'
import { type RunContext, Scheduler } from './scheduler.js'

const NOW = Date.UTC(2026, 11, 29, 10, 0)
const kLock = token<MemoryLock>(Symbol('lock'))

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
  /** The profile of the job classes the application holds. */
  profile: string
  schedule?: ScheduleConfigurer<AppConfig>
  tree?: Record<string, unknown>
  lazy?: boolean
  /** Bound under `kLock`. */
  lock?: MemoryLock
}

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()

  for (const close of opened.splice(0)) {
    await close()
  }
})

function newApp({ profile, schedule, tree = {}, lazy, lock }: Options) {
  const config = newConfiguration(schema)
    .source(new InlineConfigSource({ app: tree }))
    .build().config
  const container = new CaffeineIoC({ profiles: [profile], lazy })
  if (lock !== undefined) {
    container.bind(kLock, t => t.toValue(lock))
  }
  const app = createApplication({ container, config })
    .install(Schedule<AppConfig>(schedule))
    .shutdown(s => s.drainDelay(0).signals(false))
  opened.push(() => app.close())

  return app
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

/** Declares a class with one job, `a`, held by the applications of `profile`. */
function cronJob(profile: string, expression: string, options?: { timezone?: string; paused?: boolean }): void {
  @ScheduledJobs()
  @Profile(profile)
  class Jobs {
    @Cron('a', expression, options)
    run(): void {}
  }
  void Jobs
}

/** Declares a class with one job, `a`, held by the applications of `profile`. */
function everyJob(profile: string, interval: number): void {
  @ScheduledJobs()
  @Profile(profile)
  class Jobs {
    @Every('a', interval)
    run(): void {}
  }
  void Jobs
}

describe('planJobs lookup', () => {
  it('runs both jobs of a method that is a cron job and an interval', async () => {
    let runs = 0

    @ScheduledJobs()
    @Profile('both-kinds')
    class Jobs {
      @Cron('cron', '*/5 * * * *')
      @Every('every', 5 * Minute)
      run(): void {
        runs++
      }
    }
    void Jobs

    const scheduler = await run({ profile: 'both-kinds' })
    await vi.advanceTimersByTimeAsync(5 * Minute)

    expect(Object.keys(nextRuns(scheduler)).toSorted()).toEqual(['cron', 'every'])
    expect(runs).toBe(2)
  })

  it('runs an interval on its multiples, whenever the application starts', async () => {
    const runs: string[] = []

    @ScheduledJobs()
    @Profile('multiples')
    class Jobs {
      @Every('a', 5 * Minute)
      run(): void {
        runs.push(new Date().toISOString())
      }
    }
    void Jobs

    await run({ profile: 'multiples' }, NOW + 2 * Minute)
    await vi.advanceTimersByTimeAsync(10 * Minute)

    expect(runs).toEqual(['2026-12-29T10:05:00.000Z', '2026-12-29T10:10:00.000Z'])
  })

  it('keeps an interval an interval when its options carry the settings of a cron job', async () => {
    const shared = { paused: false, expression: '0 3 * * *', interval: 15 * Minute, utcOffset: 60 }

    @ScheduledJobs()
    @Profile('shared-options')
    class Jobs {
      @Every('a', 5 * Minute, shared)
      run(): void {}
    }
    void Jobs

    const scheduler = await run({ profile: 'shared-options' })

    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-29T10:05:00.000Z' })
  })

  it('reads the expression, the interval, the timezone and paused from the configuration', async () => {
    @ScheduledJobs()
    @Profile('from-configuration')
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
    void Jobs

    const scheduler = await run({
      profile: 'from-configuration',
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
    @ScheduledJobs()
    @Profile('left-out')
    class Jobs {
      @Cron('a', '0 3 * * *', (job, { config }: Kit) => {
        job.timezone = config.app.timezone
        job.paused = config.app.on
      })
      run(): void {}
    }
    void Jobs

    const scheduler = await run({ profile: 'left-out', schedule: s => s.timezone('Asia/Tokyo') })

    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-29T18:00:00.000Z' })
    expect(scheduler.jobs.get('a')!.isRunning()).toBe(true)
  })

  it('shows a callback the expression given beside it, which it may replace', async () => {
    const seen: unknown[] = []

    @ScheduledJobs()
    @Profile('replaced')
    class Jobs {
      @Cron('a', '0 3 * * *', job => {
        seen.push(job.expression)
        job.expression = '0 12 * * *'
      })
      run(): void {}
    }
    void Jobs

    const scheduler = await run({ profile: 'replaced', schedule: s => s.timezone('UTC') })

    expect(seen).toEqual(['0 3 * * *'])
    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-29T12:00:00.000Z' })
  })

  it('counts an interval no expression can say on its multiples', async () => {
    const runs: number[] = []

    @ScheduledJobs()
    @Profile('odd-interval')
    class Jobs {
      @Every('a', 7 * Minute)
      run(): void {
        runs.push(Date.now())
      }
    }
    void Jobs

    // `bootstrap()` has read the real clock by now, so the faked time must be later.
    await run({ profile: 'odd-interval' }, (Math.floor(Date.now() / Day) + 1) * Day)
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

  @ScheduledJobs()
  @Profile('settings')
  class Jobs {
    @Cron('cron.options', '0 3 * * *', cron)
    cronOptions(_run: RunContext, given: typeof context): void {
      received.push(given)
    }

    @Cron(
      'cron.callback',
      (job: CronSettings<typeof context>) => void Object.assign(job, cron, { expression: '0 3 * * *' }),
    )
    cronCallback(_run: RunContext, given: typeof context): void {
      received.push(given)
    }

    @Every('every.options', 5 * Minute, every)
    everyOptions(_run: RunContext, given: typeof context): void {
      received.push(given)
    }

    @Every(
      'every.callback',
      (job: EverySettings<typeof context>) => void Object.assign(job, every, { interval: 5 * Minute }),
    )
    everyCallback(_run: RunContext, given: typeof context): void {
      received.push(given)
    }
  }
  void Jobs

  it.each([
    ['cron.options', '0 3 * * *', { ...cron, interval: (2 * Hour) / Second }],
    ['cron.callback', '0 3 * * *', { ...cron, interval: (2 * Hour) / Second }],
    ['every.options', '*/5 * * * *', { ...every, timezone: 'UTC' }],
    ['every.callback', '*/5 * * * *', { ...every, timezone: 'UTC' }],
  ])('hands croner every setting of %s, and the method its context', async (name, expression, options) => {
    const scheduler = await run({ profile: 'settings', schedule: s => s.timezone('Asia/Tokyo') })

    const job = scheduler.jobs.get(name)!

    expect(job.options).toEqual(new Croner(expression, options).options)
    expect(job.runsLeft()).toBe(3)

    received.length = 0
    await scheduler.trigger(name)
    expect(received).toHaveLength(1)
    expect(received[0]).toBe(context)
  })
})

describe('planJobs locks', () => {
  it('takes the lock options of a job from its decorator, or from the configuration', async () => {
    const runs: string[] = []

    @ScheduledJobs()
    @Profile('lock-options')
    class Jobs {
      @Cron('cron', '* * * * *', { lock: { ttl: Minute } })
      cron(): void {}

      @Every('every', Minute, { lock: { ttl: 2 * Minute } })
      every(): void {}

      @Cron('free', '* * * * *', { lock: false })
      free(): void {
        runs.push('free')
      }

      @Every('switched', Minute, (job, { config }: Kit) => {
        job.lock = config.app.on === true ? {} : false
      })
      switched(): void {
        runs.push('switched')
      }
    }
    void Jobs

    const lock = new MemoryLock()
    await run({ profile: 'lock-options', schedule: s => s.lock(kLock), lock, tree: { on: false } })
    await vi.advanceTimersByTimeAsync(Minute)

    expect(runs.toSorted()).toEqual(['free', 'switched'])
    expect(Object.fromEntries(lock.taken.map(({ key, ttl }) => [key, ttl]))).toEqual({
      'schedule:cron': Minute,
      'schedule:every': 2 * Minute,
    })
  })

  it('refuses lock options at start-up when Schedule has no lock, so that no job runs unlocked unnoticed', async () => {
    @ScheduledJobs()
    @Profile('options-without-lock')
    class Jobs {
      @Cron('a', '* * * * *', { lock: { ttl: Minute } })
      run(): void {}
    }
    void Jobs

    await refused({ profile: 'options-without-lock' })
  })

  it('refuses a hold that is not a duration at start-up', async () => {
    @ScheduledJobs()
    @Profile('wrong-hold')
    class Jobs {
      @Every('a', Minute, { lock: { hold: -1 } })
      run(): void {}
    }
    void Jobs

    await refused({ profile: 'wrong-hold', schedule: s => s.lock(kLock), lock: new MemoryLock() })
  })
})

describe('planJobs timezones', () => {
  it('prefers the timezone of a job over the one of the application', async () => {
    @ScheduledJobs()
    @Profile('own-timezone')
    class Jobs {
      @Cron('own', '0 3 * * *', { timezone: 'America/New_York' })
      own(): void {}

      @Cron('shared', '0 3 * * *')
      shared(): void {}
    }
    void Jobs

    const scheduler = await run({ profile: 'own-timezone', schedule: s => s.timezone('Asia/Tokyo') })

    expect(nextRuns(scheduler)).toEqual({ own: '2026-12-30T08:00:00.000Z', shared: '2026-12-29T18:00:00.000Z' })
  })

  it('keeps an interval in UTC, whatever the timezone of the application', async () => {
    @ScheduledJobs()
    @Profile('interval-utc')
    class Jobs {
      @Every('a', Day)
      run(): void {}
    }
    void Jobs

    const scheduler = await run({ profile: 'interval-utc', schedule: s => s.timezone('Asia/Kolkata') })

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
  ])('$title as clocks change', async ({ title, expression, from, drive, expected }) => {
    const runs: string[] = []

    @ScheduledJobs()
    @Profile(title)
    class Jobs {
      @Cron('a', expression, { timezone: 'America/New_York' })
      run(): void {
        runs.push(new Date().toISOString())
      }
    }
    void Jobs

    await run({ profile: title }, from)
    await vi.advanceTimersByTimeAsync(drive)

    expect(runs).toEqual(expected)
  })
})

describe('planJobs paused jobs', () => {
  it('lists its next run, does not run it on time and runs it on demand', async () => {
    let runs = 0

    @ScheduledJobs()
    @Profile('paused')
    class Jobs {
      @Cron('a', '0 3 * * *', { paused: true })
      run(): void {
        runs++
      }
    }
    void Jobs

    const scheduler = await run({ profile: 'paused', schedule: s => s.timezone('UTC') })
    await vi.advanceTimersByTimeAsync(Day)

    expect(nextRuns(scheduler)).toStrictEqual({ a: '2026-12-31T03:00:00.000Z' })
    expect(runs).toBe(0)
    await expect(scheduler.trigger('a')).resolves.toEqual({ executed: true })
    expect(runs).toBe(1)
  })

  it('refuses a wrong expression all the same', async () => {
    cronJob('paused-wrong', 'nonsense', { paused: true })

    await refused({ profile: 'paused-wrong' })
  })
})

describe('planJobs rescheduled jobs', () => {
  const schedule: ScheduleConfigurer<AppConfig> = s => s.timezone('Asia/Tokyo')

  it('gives an interval job an expression in place of its interval, in the timezone of the application', async () => {
    everyJob('rescheduled-interval', 7 * Minute)

    const scheduler = await run({ profile: 'rescheduled-interval', schedule })

    const job = scheduler.reschedule('a', '*/5 * * * *')
    expect(job.nextRuns(3).map(date => date.toISOString())).toEqual([
      '2026-12-29T10:05:00.000Z',
      '2026-12-29T10:10:00.000Z',
      '2026-12-29T10:15:00.000Z',
    ])

    scheduler.reschedule('a', '0 12 * * *')
    expect(nextRuns(scheduler)).toEqual({ a: '2026-12-30T03:00:00.000Z' })
  })

  it('keeps the moments an interval job starts and stops at, which are read in UTC', async () => {
    @ScheduledJobs()
    @Profile('rescheduled-dates')
    class Jobs {
      @Every('a', Minute, { startAt: '2026-12-29T11:00:00', stopAt: '2026-12-29T12:00:00' })
      run(): void {}
    }
    void Jobs

    const scheduler = await run({ profile: 'rescheduled-dates', schedule })

    const job = scheduler.reschedule('a', '*/30 * * * *')
    expect(job.nextRuns(5).map(date => date.toISOString())).toEqual([
      '2026-12-29T11:00:00.000Z',
      '2026-12-29T11:30:00.000Z',
    ])
  })

  it('keeps the error handlers of its class', async () => {
    const err = new Error('boom')
    const handled: unknown[] = []

    @ScheduledJobs()
    @Profile('rescheduled-handlers')
    class Jobs {
      @Cron('a', '0 3 * * *')
      run(): void {
        throw err
      }

      @OnJobError(Error)
      failed(_run: RunContext, error: Error): void {
        handled.push(error)
      }
    }
    void Jobs

    const scheduler = await run({ profile: 'rescheduled-handlers' })
    scheduler.reschedule('a', '0 4 * * *')

    await expect(scheduler.trigger('a')).rejects.toBe(err)
    expect(handled).toHaveLength(1)
    expect(handled[0]).toBe(err)
  })
})

describe('planJobs refusals', () => {
  it.each([
    ['an expression that is not one', (profile: string) => cronJob(profile, 'nonsense')],
    ['an unknown timezone', (profile: string) => cronJob(profile, '0 3 * * *', { timezone: 'Mars/Olympus' })],
    ['an interval that is not whole seconds', (profile: string) => everyJob(profile, 1500)],
  ])('refuses %s', async (title, declare) => {
    declare(title)

    await refused({ profile: title })
  })

  it('refuses an expression the configuration does not set', async () => {
    @ScheduledJobs()
    @Profile('no-expression-configured')
    class Jobs {
      @Cron('a', (job, { config }: Kit) => {
        job.expression = config.app.cron!
      })
      run(): void {}
    }
    void Jobs

    await refused({ profile: 'no-expression-configured' })
  })

  it('refuses a callback that sets no expression', async () => {
    @ScheduledJobs()
    @Profile('no-expression')
    class Jobs {
      @Cron('a', () => {})
      run(): void {}
    }
    void Jobs

    await refused({ profile: 'no-expression' })
  })

  it('refuses a callback that sets no interval', async () => {
    @ScheduledJobs()
    @Profile('no-interval')
    class Jobs {
      @Every('a', () => {})
      run(): void {}
    }
    void Jobs

    await refused({ profile: 'no-interval' })
  })

  it('fails start-up with what a callback throws', async () => {
    const err = new Error('boom')

    @ScheduledJobs()
    @Profile('callback-throws')
    class Jobs {
      @Cron('a', '0 3 * * *', () => {
        throw err
      })
      run(): void {}
    }
    void Jobs

    await expect(newApp({ profile: 'callback-throws' }).bootstrap()).rejects.toBe(err)
  })

  it('refuses one name in two classes', async () => {
    cronJob('two-classes', '0 3 * * *')
    everyJob('two-classes', Minute)

    await refused({ profile: 'two-classes' })
  })

  it('refuses one name for a cron job and an interval of one class', async () => {
    @ScheduledJobs()
    @Profile('two-kinds')
    class Jobs {
      @Cron('a', '0 3 * * *')
      cron(): void {}

      @Every('a', Minute)
      every(): void {}
    }
    void Jobs

    await refused({ profile: 'two-kinds' })
  })

  it.each([
    ['transient', Scopes.TRANSIENT],
    ['request-scoped', Scopes.REQUEST],
    ['refresh-scoped', Scopes.REFRESH],
  ])('refuses a job in a %s class, naming both', async (title, scope) => {
    @ScheduledJobs()
    @Lifetime(scope)
    @Profile(title)
    class Jobs {
      @Every('a', Minute)
      run(): void {}
    }
    void Jobs

    const err = await refused({ profile: title })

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
      @ScheduledJobs()
      @Lifetime(custom)
      @Profile('custom-scope')
      class Jobs {
        @Every('a', Minute)
        run(): void {}
      }
      void Jobs

      await refused({ profile: 'custom-scope' })
    } finally {
      unbindScope(custom)
    }
  })

  it('refuses an unknown timezone of the application', async () => {
    cronJob('application-timezone', '0 3 * * *')

    await refused({ profile: 'application-timezone', schedule: s => s.timezone('Mars/Olympus') })
  })

  it('refuses a wrong expression at start-up in a lazy container too', async () => {
    cronJob('lazy', 'nonsense')

    await refused({ profile: 'lazy', lazy: true })
  })
})
